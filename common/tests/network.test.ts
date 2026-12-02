import { getDefaultResultOrder, setDefaultResultOrder } from "node:dns";
import { getDefaultAutoSelectFamily, getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamily, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADDRESS_ATTEMPT_TIMEOUT_MS, applyNetworkDefaults, applyOutboundNetwork, DEFAULT_CONNECT_TIMEOUT_MS, formatOutboundTrace, isClientCloseOfStartedResponse, refreshOutboundNetwork, resolveOutboundTimeouts, shouldLogOutboundTrace, SLOW_OUTBOUND_MS, withLoopbackHosts } from "../engine/runtime/network.js";
import { NetworkStore, normalizeProxyUrl } from "../engine/network/store.js";

describe("applyNetworkDefaults", () => {
  let autoSelectFamily: boolean;
  let attemptTimeout: number;
  let resultOrder: ReturnType<typeof getDefaultResultOrder>;

  beforeEach(() => {
    autoSelectFamily = getDefaultAutoSelectFamily();
    attemptTimeout = getDefaultAutoSelectFamilyAttemptTimeout();
    resultOrder = getDefaultResultOrder();
  });
  afterEach(() => {
    // These are process globals — restore them so a run here cannot change how other tests connect.
    setDefaultAutoSelectFamily(autoSelectFamily);
    setDefaultAutoSelectFamilyAttemptTimeout(attemptTimeout);
    setDefaultResultOrder(resultOrder);
  });

  it("prefers IPv4 but keeps address racing on, with a short per-attempt budget", () => {
    // Start from a state that differs on all three axes, so the assertions cannot pass by accident.
    setDefaultResultOrder("verbatim");
    setDefaultAutoSelectFamily(false);
    setDefaultAutoSelectFamilyAttemptTimeout(5_000);

    applyNetworkDefaults();

    expect(getDefaultResultOrder()).toBe("ipv4first");
    // Racing must stay on: turning it off was what made a blackholed first address cost the whole
    // connect budget (15s × retries) instead of 300ms before the second address was dialled.
    expect(getDefaultAutoSelectFamily()).toBe(true);
    expect(getDefaultAutoSelectFamilyAttemptTimeout()).toBe(ADDRESS_ATTEMPT_TIMEOUT_MS);
  });

  it("gives one address a budget a real handshake can fit in, not a stopwatch for giving up", () => {
    // The budget is an *attempt* budget, not a give-up budget: Node aborts the dial with ETIMEDOUT
    // when it expires, so a value below the real handshake time turns every attempt into a failure
    // instead of racing on to a working sibling. Measured 2026-11-23 against a Cloudflare edge 250ms
    // away: healthy single dials 200–260ms, but a 10-way burst pushes the TCP connect itself past 3s,
    // and the agent opens exactly that burst on every model-discovery sweep. At 300ms, 10 fresh
    // pooled connections succeeded 0/30; at 2000ms, 29/30; at 3000ms and 5000ms, 30/30.
    expect(ADDRESS_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(3_000);
  });

  it("keeps room for more than one address inside the connect budget", () => {
    // The property worth keeping is "a dead record costs one attempt, not the whole connect budget".
    // That needs at least two attempts to fit, or the budget below is pointless.
    expect(ADDRESS_ATTEMPT_TIMEOUT_MS * 2).toBeLessThan(DEFAULT_CONNECT_TIMEOUT_MS);
  });
});

describe("resolveOutboundTimeouts", () => {
  it("defaults to a bounded body timeout so a dead stream retries instead of hanging", () => {
    const timeouts = resolveOutboundTimeouts({});
    expect(timeouts.bodyTimeout).toBeGreaterThan(0);
    expect(timeouts.headersTimeout).toBeGreaterThan(0);
    expect(timeouts.connectTimeout).toBeGreaterThan(0);
  });

  it("waits 120s for response headers so a large prompt can finish its prefill", () => {
    // A ~120k-token prompt measures ~52.7s to first byte, i.e. inside the old 60s budget by a hair;
    // the header wait must stay well above that. The body (inactivity) budget is a separate concern
    // and stays tighter, so raising the header wait cannot hide a frozen stream.
    const timeouts = resolveOutboundTimeouts({});
    expect(timeouts.headersTimeout).toBe(120_000);
    expect(timeouts.bodyTimeout).toBeLessThan(timeouts.headersTimeout);
  });

  it("lets the environment override a budget, and 0 disable it", () => {
    const timeouts = resolveOutboundTimeouts({
      PROTO_AGENT_BODY_TIMEOUT_MS: "120000",
      PROTO_AGENT_HEADERS_TIMEOUT_MS: "0",
    } as NodeJS.ProcessEnv);
    expect(timeouts.bodyTimeout).toBe(120_000);
    expect(timeouts.headersTimeout).toBe(0);
  });

  it("ignores a non-numeric value rather than turning it into NaN", () => {
    const timeouts = resolveOutboundTimeouts({ PROTO_AGENT_BODY_TIMEOUT_MS: "60s" } as NodeJS.ProcessEnv);
    expect(Number.isFinite(timeouts.bodyTimeout)).toBe(true);
    expect(timeouts.bodyTimeout).toBeGreaterThan(0);
  });
});

describe("withLoopbackHosts", () => {
  it("always includes loopback so local adapters never go through the proxy", () => {
    const result = withLoopbackHosts("example.com");
    expect(result).toContain("example.com");
    expect(result).toContain("127.0.0.1");
    expect(result).toContain("localhost");
    expect(result).toContain("::1");
  });

  it("de-duplicates case-insensitively", () => {
    const entries = withLoopbackHosts("127.0.0.1, LOCALHOST").toLowerCase().split(",");
    expect(entries.filter((entry) => entry === "127.0.0.1")).toHaveLength(1);
    expect(entries.filter((entry) => entry === "localhost")).toHaveLength(1);
  });
});

describe("applyOutboundNetwork", () => {
  const previous = getGlobalDispatcher();
  const savedHttps = process.env.HTTPS_PROXY;
  const savedHttp = process.env.HTTP_PROXY;
  afterEach(() => {
    setGlobalDispatcher(previous);
    process.env.HTTPS_PROXY = savedHttps;
    process.env.HTTP_PROXY = savedHttp;
  });

  it("installs a dispatcher and reports a direct connection", () => {
    const summary = applyOutboundNetwork({});
    expect(getGlobalDispatcher()).toBeInstanceOf(EnvHttpProxyAgent);
    expect(summary).toMatch(/^direct,/);
  });

  it("uses the configured proxy and folds loopback into no_proxy", () => {
    const summary = applyOutboundNetwork({ proxy: "http://127.0.0.1:1083", noProxy: "example.com" });
    expect(summary).toContain("http://127.0.0.1:1083");
    expect(summary).toContain("example.com");
    expect(summary).toContain("localhost");
  });

  it("resets the pool on a header timeout so the retry dials a fresh socket", () => {
    // The incident: a stale keep-alive socket swallows the request, undici times out after the header
    // budget, and pi's retry reuses the same dead pool. Resetting has to install a *different* agent,
    // and must not thrash when one blip times out many requests at once.
    process.env.PROTO_AGENT_HEADERS_TIMEOUT_MS = "1000";
    try {
      applyOutboundNetwork({});
      const before = getGlobalDispatcher();
      expect(refreshOutboundNetwork("headers timeout", { force: true })).toMatch(/^direct,/);
      expect(getGlobalDispatcher()).not.toBe(before);
      // Throttled: a burst of timeouts must not rebuild the pool per request.
      expect(refreshOutboundNetwork("headers timeout")).toBeUndefined();
    } finally {
      delete process.env.PROTO_AGENT_HEADERS_TIMEOUT_MS;
    }
  });

  it("traces the facts a failed model request leaves behind", () => {
    const failed = { method: "POST", url: "https://api.example/v1/chat/completions", ms: 120_004, error: "UND_ERR_HEADERS_TIMEOUT" };
    expect(formatOutboundTrace(failed)).toBe(
      "POST https://api.example/v1/chat/completions failed after 120004ms error=UND_ERR_HEADERS_TIMEOUT",
    );
    const slow = { method: "POST", url: "https://api.example/x", ms: 900, headersMs: 700, status: 200, cfRay: "8f2-ABC", traceId: "t-1" };
    expect(formatOutboundTrace(slow)).toBe("POST https://api.example/x 200 in 900ms headers=700ms cf-ray=8f2-ABC trace=t-1");
    // Every failure is evidence; a request only when it is slow enough to be a warning sign.
    expect(shouldLogOutboundTrace(failed)).toBe(true);
    expect(shouldLogOutboundTrace({ ...slow, status: 502 })).toBe(true);
    expect(shouldLogOutboundTrace(slow)).toBe(false);
    expect(shouldLogOutboundTrace({ ...slow, ms: SLOW_OUTBOUND_MS })).toBe(true);
  });

  it("separates a caller-side stream teardown from a provider that died mid-answer", () => {
    // undici words both as `AbortError: The operation was aborted.`, and the SDK tears its own stream
    // down on the completion sentinel — so every *successful* streamed answer ends that way. Counting
    // it as a failure is how 1566 healthy requests a day got logged as provider breakage.
    const teardown = Object.assign(new Error("The operation was aborted."), { name: "AbortError", code: 20 });
    expect(isClientCloseOfStartedResponse(teardown, true)).toBe(true);
    // Same error before the first byte is the SDK's own client timeout — a real failure.
    expect(isClientCloseOfStartedResponse(teardown, false)).toBe(false);
    // A killed socket is not an abort, whatever the headers said.
    expect(isClientCloseOfStartedResponse(Object.assign(new Error("terminated"), { code: "UND_ERR_SOCKET" }), true)).toBe(false);
    const closed = { method: "POST", url: "https://api.example/v1/chat/completions", ms: 2400, headersMs: 1700, status: 200, clientClosed: true };
    expect(formatOutboundTrace(closed)).toBe("POST https://api.example/v1/chat/completions 200 in 2400ms (closed by caller) headers=1700ms");
    // Loggable on the usual terms (a slow stream is a warning sign), and never counted as an error.
    expect(shouldLogOutboundTrace({ ...closed, ms: SLOW_OUTBOUND_MS })).toBe(true);
    // A quick, complete answer stays out of the log, exactly like any other success.
    expect(shouldLogOutboundTrace(closed)).toBe(false);
    expect(formatOutboundTrace({ ...closed, clientClosed: undefined, ms: 100 })).toBe("POST https://api.example/v1/chat/completions 200 in 100ms headers=1700ms");
  });

  it("ignores HTTPS_PROXY in the environment — only the platform config counts", () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    const summary = applyOutboundNetwork({});
    expect(summary).toMatch(/^direct,/);
    expect(summary).not.toContain("127.0.0.1:9");
  });
});

describe("NetworkStore", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "net-store-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("defaults to a direct connection when nothing is stored", async () => {
    expect(await new NetworkStore(dir).get()).toEqual({ proxy: "", noProxy: "" });
  });

  it("round-trips proxy and noProxy through the file", async () => {
    const store = new NetworkStore(dir);
    await store.save({ proxy: "  http://127.0.0.1:1083 ", noProxy: " a.com " });
    expect(await store.get()).toEqual({ proxy: "http://127.0.0.1:1083", noProxy: "a.com" });
  });

  it("falls back to direct when the file is corrupt", async () => {
    await writeFile(path.join(dir, "network.json"), "{not json", "utf8");
    expect(await new NetworkStore(dir).get()).toEqual({ proxy: "", noProxy: "" });
  });
});

describe("normalizeProxyUrl", () => {
  it("treats empty as direct and accepts http(s)/socks", () => {
    expect(normalizeProxyUrl("")).toBe("");
    expect(normalizeProxyUrl("http://127.0.0.1:1083")).toBe("http://127.0.0.1:1083");
    expect(normalizeProxyUrl("socks5://127.0.0.1:1080")).toBe("socks5://127.0.0.1:1080");
  });

  it("rejects a value that is not a URL or uses an unsupported scheme", () => {
    expect(() => normalizeProxyUrl("127.0.0.1:1083")).toThrow();
    expect(() => normalizeProxyUrl("ftp://example.com")).toThrow();
  });
});
