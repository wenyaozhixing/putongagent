import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamily, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

/**
 * How long one address gets before the next one is tried (see {@link applyNetworkDefaults}).
 *
 * Bounded, but **not tight**: this is a budget for a *succeeding* handshake, not just for giving up.
 * Node races the resolved addresses and gives each attempt this long, and an attempt that outlives it
 * is aborted with `ETIMEDOUT` — so a budget below the real handshake time fails every attempt instead
 * of falling through to a working sibling.
 *
 * 300ms was that bug. Measured 2026-11-23 against `amr-link.open-design.ai` (Cloudflare edge, ~250ms
 * TCP RTT from here): a single dial lands in 200–260ms, but under a 10-way burst the TCP connect alone
 * reaches 3.4s, and the agent opens exactly such a burst on every model-discovery sweep. Opening 10
 * fresh pooled connections per round, budget → successes: 300ms → 0/30, 1000ms → 13/30, 1500ms →
 * 12/30, 2000ms → 29/30, 3000ms → 30/30. The failures all read `Connect Timeout Error (attempted
 * addresses: … timeout: 15000ms)` with every IPv4 attempt `ETIMEDOUT` and the AAAA records
 * `ENETUNREACH`, i.e. the per-attempt timer killed healthy sockets before undici's 15s budget was
 * anywhere near spent.
 *
 * 5s covers the measured worst case with margin and still leaves room for three attempts inside
 * {@link DEFAULT_CONNECT_TIMEOUT_MS}, so a genuinely blackholed record costs 5s — never the whole
 * connect budget, which is the property this knob exists for.
 */
export const ADDRESS_ATTEMPT_TIMEOUT_MS = 5_000;

/**
 * Process-wide outbound network defaults. Call once, before the first request.
 *
 * Two failures look the same from outside ("the provider is down") but need opposite settings, so
 * neither is left to Node's defaults:
 *
 *  1. **Dual-stack racing.** Node's Happy Eyeballs dials A and AAAA at once. On a machine whose DNS
 *     answers with AAAA but that has no IPv6 route (an IPv4-only LAN, or a tailscale that only hands
 *     out a ULA address), those attempts hold the connection until the whole attempt is abandoned and
 *     the reachable IPv4 address is never used. `curl` does not race by default, so it reaches the
 *     same URL fine — which is what makes this look like a provider problem instead of a local one.
 *  2. **No retry across sibling addresses.** Racing off also disables retrying *within* one family:
 *     Node dials the first address DNS returned and gives up if it does not answer. 2026-10-29 on a
 *     Windows host, `api.commandcode.ai` resolved to two Cloudflare edges and that network blackholed
 *     SYNs to the first one — so every request burned the whole connect budget (15s × retries) while
 *     the second address answered in 220ms. Nothing above sees this: it is not a slow model, just a
 *     dead first address.
 *
 * So racing stays **on** with a short per-attempt budget, plus IPv4 first: an unreachable IPv6 record
 * costs {@link ADDRESS_ATTEMPT_TIMEOUT_MS} before IPv4 is tried (instead of hanging the connect), and
 * a blackholed sibling IPv4 address costs the same before the next one is dialled. The attempt budget
 * is what makes racing safe again — do not turn one off without the other.
 */
export function applyNetworkDefaults(): void {
  setDefaultResultOrder("ipv4first");
  setDefaultAutoSelectFamily(true);
  setDefaultAutoSelectFamilyAttemptTimeout(ADDRESS_ATTEMPT_TIMEOUT_MS);
}

/** Connect (TCP + TLS) budget. A hung handshake is a dead path, not a slow model. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
/**
 * Time to the first response header.
 *
 * "Providers answer before they start generating" only holds for small prompts. A large one must be
 * prefilled first, and the provider flushes no header until that prefill is done — measured against
 * CommandCode (through the local proxy) with a single key: TTFB 2.6–9.2s for a small prompt, 13.2s for
 * ~30k tokens (879KB), 52.7s for ~120k tokens (3.5MB). At a 60s budget the large end sits right on the
 * edge, so every retry of the same turn timed out identically and the turn failed for good.
 *
 * 120s only means "keep waiting for a *first byte* longer". It does not relax the "stream froze" case:
 * that is {@link DEFAULT_BODY_TIMEOUT_MS}, the inactivity budget, which stays at 60s. A live stream
 * answers the header question in seconds, so a slow header and a dead stream stay two different
 * failures — do not raise one to compensate for the other.
 */
export const DEFAULT_HEADERS_TIMEOUT_MS = 120_000;
/**
 * Inactivity budget on the response body: the longest we tolerate between two chunks of a streaming
 * answer. This is the fix for "the turn froze and never came back".
 *
 * Provider gateways (CommandCode behind Cloudflare, and similar) intermittently keep the TCP
 * connection open but stop sending SSE bytes. Nothing above detects that: the stream parser just
 * waits, the UI shows "thinking" forever, and the turn only ends when the whole-turn watchdog
 * (`timeoutSeconds`, default 86400s) finally fires. undici's default body timeout is 300s, so in
 * practice a dead stream costs 300s × (1 + retries) before the user sees anything.
 *
 * A finite body timeout turns that silence into a normal, *retryable* transport error
 * (`UND_ERR_BODY_TIMEOUT` / "terminated"), which the SDK's own backoff retry (2s→4s→8s) already
 * matches — so a stalled attempt is dropped and re-issued instead of hanging. A live stream sends
 * deltas every few milliseconds (even "thinking" is streamed), so 60s of silence is unambiguous.
 *
 * `PROTO_AGENT_BODY_TIMEOUT_MS=0` disables it (the SDK/provider then enforces its own deadline).
 */
export const DEFAULT_BODY_TIMEOUT_MS = 60_000;

export interface OutboundTimeouts {
  connectTimeout: number;
  headersTimeout: number;
  bodyTimeout: number;
}

/** Read a millisecond budget from the environment. `<= 0` (or a non-number) falls back. */
function envTimeout(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function resolveOutboundTimeouts(env: NodeJS.ProcessEnv = process.env): OutboundTimeouts {
  return {
    connectTimeout: envTimeout(env, "PROTO_AGENT_CONNECT_TIMEOUT_MS", DEFAULT_CONNECT_TIMEOUT_MS),
    headersTimeout: envTimeout(env, "PROTO_AGENT_HEADERS_TIMEOUT_MS", DEFAULT_HEADERS_TIMEOUT_MS),
    bodyTimeout: envTimeout(env, "PROTO_AGENT_BODY_TIMEOUT_MS", DEFAULT_BODY_TIMEOUT_MS),
  };
}

/** 出站代理配置：全平台共享、运行期可改（存 `runtime/network.json`，见 engine/network/store.ts）。 */
export interface OutboundProxyConfig {
  /** 代理 URL；空 = 直连。只来自平台配置，**不读** `HTTPS_PROXY` / `HTTP_PROXY` 环境变量。 */
  proxy?: string;
  /** 逗号/空格分隔的"不走代理"主机；loopback 由这里自动补。 */
  noProxy?: string;
}

/** 本机回环主机。绝不能走代理：opencode 的本地 server、dsh warmup 探针都在 127.0.0.1。 */
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"];

/** 把 loopback 补进 no_proxy（去重、大小写无关），避免开了代理就把本地适配器一并打死。 */
export function withLoopbackHosts(noProxy: string | undefined): string {
  const entries = (noProxy ?? "").split(/[,\s]+/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
  const present = new Set(entries.map((entry) => entry.toLowerCase()));
  for (const host of LOOPBACK_NO_PROXY) {
    if (!present.has(host)) { entries.push(host); present.add(host); }
  }
  return entries.join(",");
}

/**
 * Install the process-wide undici dispatcher used by every `fetch` in this process (model discovery,
 * pi-sdk / dsh / opencode / claude requests — Node's global fetch reads this dispatcher).
 *
 * It does two things the default does not:
 *  1. **Honours the platform's configured proxy** (`config.proxy` / `config.noProxy`, from
 *     `runtime/network.json`). The `pi` CLI reads `HTTPS_PROXY` in its entry point, but the platform
 *     imports the SDK *library*, whose entry never runs that code — so a gateway reachable only
 *     through a proxy looked "unreachable". We deliberately do **not** fall back to the environment:
 *     the packaged/desktop process has no shell env, and a silent env fallback makes the setting look
 *     "sometimes on". `httpProxy`/`httpsProxy`/`noProxy` are always passed explicitly (empty string
 *     when unset) so undici cannot quietly read `process.env` on our behalf.
 *  2. **Bounds inactivity** (`resolveOutboundTimeouts`) so a dead stream aborts and retries instead
 *     of freezing the turn — see {@link DEFAULT_BODY_TIMEOUT_MS}. Two different budgets: the header
 *     wait ({@link DEFAULT_HEADERS_TIMEOUT_MS}) covers prefill before the first byte, the body one
 *     covers silence inside a stream that has already started.
 *
 * Returns a one-line human description for the startup log.
 */
export function applyOutboundNetwork(config: OutboundProxyConfig = {}): string {
  const { connectTimeout, headersTimeout, bodyTimeout } = resolveOutboundTimeouts();
  const proxy = config.proxy?.trim() ?? "";
  const noProxy = proxy ? withLoopbackHosts(config.noProxy) : "";
  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: proxy, httpsProxy: proxy, noProxy,
    connectTimeout, headersTimeout, bodyTimeout,
  });
  instrumentDispatcher(dispatcher);
  setGlobalDispatcher(dispatcher);
  currentOutbound = { dispatcher, config };
  const body = bodyTimeout > 0 ? `${bodyTimeout}ms` : "off";
  return proxy
    ? `proxy ${proxy} (no_proxy=${noProxy}), bodyTimeout=${body}`
    : `direct, bodyTimeout=${body}`;
}

/** 当前生效的出站 dispatcher 与建它的配置，`refreshOutboundNetwork` 用同一份配置重建。 */
let currentOutbound: { dispatcher: EnvHttpProxyAgent; config: OutboundProxyConfig } | undefined;
/** 重建连接池的最小间隔：一次网络抖动会让多个请求同时超时，不能每个都换一遍池。 */
export const REFRESH_MIN_INTERVAL_MS = 5_000;
let lastRefreshAt = 0;

/**
 * Throw away the current outbound connection pool and install a fresh one, with the same config.
 *
 * Why: a sporadic `UND_ERR_HEADERS_TIMEOUT` is most often a *stale keep-alive socket* — the peer
 * (or an edge in front of it) already dropped the connection without a FIN/RST, so the request is
 * written into a dead socket and nobody ever answers. undici retries on its own, but on the *same*
 * pooled connection set, so a genuinely dead socket can burn every attempt; only a new pool makes
 * the retry reach a new connection. Hence: on a header timeout, reset the pool so the next attempt
 * dials fresh.
 *
 * Throttled (`REFRESH_MIN_INTERVAL_MS`) because one network blip times out many requests at once.
 * `force` skips the throttle (tests, and an operator-triggered reset).
 * Returns the new pool's one-line description, or `undefined` when it was throttled.
 */
export function refreshOutboundNetwork(reason: string, options: { force?: boolean } = {}): string | undefined {
  const current = currentOutbound;
  if (!current) return undefined;
  const now = Date.now();
  if (!options.force && now - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) return undefined;
  lastRefreshAt = now;
  const summary = applyOutboundNetwork(current.config);
  // Graceful close: waits for in-flight requests, then drops the sockets.
  void current.dispatcher.close().catch(() => undefined);
  console.log(`[net] outbound pool reset (${reason}): ${summary}`);
  return summary;
}

/**
 * One request, as it actually went. Platform code used to log *nothing* per request, so a failed
 * model call left no trace at all — the only evidence was the SDK's generic wording in the UI, and
 * "it happened again" could never be answered.
 */
export interface OutboundTrace {
  method: string;
  url: string;
  /** Time to the response headers, the budget `DEFAULT_HEADERS_TIMEOUT_MS` bounds. */
  headersMs?: number;
  /** Whole request, body included. */
  ms: number;
  status?: number;
  /** Cloudflare edge id — the only handle an upstream support case can be tied to. */
  cfRay?: string;
  /** Application trace id (`x-trace-id` / `x-request-id`), when the provider sends one. */
  traceId?: string;
  /** undici code (`UND_ERR_HEADERS_TIMEOUT`, `ECONNRESET`, …) or the error message. */
  error?: string;
  /**
   * This process closed a response it had already received (see {@link isClientCloseOfStartedResponse}).
   * Not a failure: the request worked, the caller simply stopped reading.
   */
  clientClosed?: boolean;
}

/** Requests slower than this are logged even when they succeed — a 40s header is the pre-failure signal. */
export const SLOW_OUTBOUND_MS = 10_000;

export function formatOutboundTrace(trace: OutboundTrace): string {
  const parts = [`${trace.method} ${trace.url}`];
  if (trace.error) parts.push(`failed after ${trace.ms}ms error=${trace.error}`);
  else if (trace.clientClosed) parts.push(`${trace.status ?? "?"} in ${trace.ms}ms (closed by caller)`);
  else parts.push(`${trace.status ?? "?"} in ${trace.ms}ms`);
  if (trace.headersMs !== undefined) parts.push(`headers=${trace.headersMs}ms`);
  if (trace.cfRay) parts.push(`cf-ray=${trace.cfRay}`);
  if (trace.traceId) parts.push(`trace=${trace.traceId}`);
  return parts.join(" ");
}

/** Log the interesting ones: every failure, every 4xx/5xx, and every request slower than `SLOW_OUTBOUND_MS`. */
export function shouldLogOutboundTrace(trace: OutboundTrace): boolean {
  return Boolean(trace.error) || (trace.status ?? 0) >= 400 || trace.ms >= SLOW_OUTBOUND_MS;
}

/**
 * Did *this process* close a response that had already arrived?
 *
 * undici reports a caller-side stream teardown as `AbortError: The operation was aborted.` — the same
 * wording it uses when the network dies mid-body, so counting it as a failure makes a healthy provider
 * look broken. It is not hypothetical: the SDK tears its own stream down as soon as it has seen the
 * completion sentinel (`messages.return = value => (receivedCompletionSentinel || controller.abort(), …)`
 * in `Stream.fromSSEResponse`), so **every** successful streamed answer ends that way. Measured
 * 2026-11-23: 1566 of that day's `amr-link` log lines were `failed after … error=The operation was
 * aborted.`, and *all 1566* had already logged `headers=` (a 200 that started streaming) — while an
 * independent script issuing the same calls, including 190s streams, failed zero times. Genuine
 * transport failures in the same log look different: `TypeError | terminated | UND_ERR_SOCKET`, or no
 * headers at all.
 *
 * Hence two conditions, both required: headers arrived (the request demonstrably worked) **and** the
 * error is an abort/`ABORT_ERR` DOMException. An abort *before* the first byte (the SDK's own client
 * timeout) stays a real failure, which is the case worth surfacing.
 */
export function isClientCloseOfStartedResponse(error: unknown, headersReceived: boolean): boolean {
  if (!headersReceived) return false;
  const record = error as { name?: unknown; code?: unknown } | null;
  if (record?.name === "AbortError" || record?.code === 20 /* DOMException.ABORT_ERR */) return true;
  return error instanceof Error && /operation was aborted/i.test(error.message);
}

/** A dispatch handler's methods differ between undici majors (v7 `onHeaders`, v8 `onResponseStart`). */
function captureHeaders(args: unknown[]): Pick<OutboundTrace, "status" | "cfRay" | "traceId"> {
  const captured: Pick<OutboundTrace, "status" | "cfRay" | "traceId"> = {};
  const fromPairs = (pairs: string[]): void => {
    for (let index = 0; index + 1 < pairs.length; index += 2) {
      const name = String(pairs[index]).toLowerCase();
      const value = String(pairs[index + 1]);
      if (name === "cf-ray") captured.cfRay = value;
      else if (name === "x-trace-id" || name === "x-request-id") captured.traceId = captured.traceId ?? value;
    }
  };
  for (const arg of args) {
    if (typeof arg === "number" && captured.status === undefined) { captured.status = arg; continue; }
    if (Array.isArray(arg)) fromPairs(arg.map((entry) => String(entry)));
    else if (arg && typeof arg === "object") {
      const record = arg as Record<string, unknown>;
      const flat: string[] = [];
      for (const [name, value] of Object.entries(record)) {
        const lower = name.toLowerCase();
        if (lower === "cf-ray" || lower === "x-trace-id" || lower === "x-request-id") {
          flat.push(lower, Array.isArray(value) ? String(value[0]) : String(value));
        }
      }
      fromPairs(flat);
    }
  }
  return captured;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code.length > 0) return code;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof cause === "string" && cause.length > 0) return cause;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wrap `dispatch` so every request through this pool is accounted for (see {@link OutboundTrace}),
 * and a header timeout resets the pool before the SDK's next attempt (see {@link refreshOutboundNetwork}).
 * Written against the generic `dispatch(options, handler)` contract with a forwarding Proxy, so it
 * works for both the undici v7 handler interface Node's built-in fetch speaks and the v8 one.
 */
function instrumentDispatcher(dispatcher: EnvHttpProxyAgent): void {
  type Dispatch = (options: unknown, handler: unknown) => boolean;
  const original = dispatcher.dispatch.bind(dispatcher) as unknown as Dispatch;
  const patched: Dispatch = (options, handler) => {
    const request = options as { method?: string; origin?: string | URL; path?: string };
    const startedAt = Date.now();
    const trace: OutboundTrace = {
      method: request.method ?? "GET",
      url: `${String(request.origin ?? "")}${String(request.path ?? "")}`,
      ms: 0,
    };
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      trace.ms = Date.now() - startedAt;
      // A caller-side teardown of a response we already have is not a failure (see
      // `isClientCloseOfStartedResponse`): record it as what it is, and keep it away from the
      // failure-only paths (failure wording, pool reset).
      if (error !== undefined && isClientCloseOfStartedResponse(error, trace.headersMs !== undefined)) trace.clientClosed = true;
      else if (error !== undefined) trace.error = errorCode(error);
      if (shouldLogOutboundTrace(trace)) console.log(`[net] ${formatOutboundTrace(trace)}`);
      // A dead keep-alive socket must not be reused by the retry: new request, new pool.
      if (trace.error === "UND_ERR_HEADERS_TIMEOUT") refreshOutboundNetwork(`headers timeout on ${trace.method} ${trace.url}`);
    };
    const intercept = (name: string, record: (args: unknown[]) => void): ((...args: unknown[]) => unknown) | undefined => {
      const method = (handler as Record<string, unknown> | null)?.[name];
      if (typeof method !== "function") return undefined;
      return (...args: unknown[]) => { record(args); return (method as (...callArgs: unknown[]) => unknown).apply(handler, args); };
    };
    // Header capture: undici renamed the handler interface (v7 `onHeaders(status, rawHeaders)` →
    // `onResponseStart(status, headers)`), and Node's built-in fetch speaks the newer one.
    const recordHeaders = (args: unknown[]): void => {
      if (trace.headersMs === undefined) trace.headersMs = Date.now() - startedAt;
      Object.assign(trace, captureHeaders(args));
    };
    const onHeaders = intercept("onHeaders", recordHeaders);
    const onResponseStart = intercept("onResponseStart", recordHeaders);
    // Failure: v7 calls `onError(error)`; the newer interface calls `onResponseError(controller, error)`,
    // so take the first argument that actually is an error rather than a fixed position.
    const failureArgs = (args: unknown[]): unknown => args.find((arg) => arg instanceof Error) ?? args[args.length - 1];
    const onError = intercept("onError", (args) => finish(failureArgs(args)));
    const onResponseError = intercept("onResponseError", (args) => finish(failureArgs(args)));
    // Success: `onComplete(trailers)` / `onResponseEnd(trailers)` — the argument is trailers, not an error.
    const onComplete = intercept("onComplete", () => finish(undefined));
    const onResponseEnd = intercept("onResponseEnd", () => finish(undefined));
    const wrappers: Record<string, ((...args: unknown[]) => unknown) | undefined> = {
      onHeaders, onResponseStart, onError, onResponseError, onComplete, onResponseEnd,
    };
    const wrapped = new Proxy(handler as object, {
      get(target, property, receiver) {
        const wrapper = typeof property === "string" ? wrappers[property] : undefined;
        if (wrapper) return wrapper;
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return original(options, wrapped);
  };
  (dispatcher as unknown as { dispatch: Dispatch }).dispatch = patched;
}
