/**
 * webcli daemon — HTTP + WebSocket bridge between the CLI and the Browser
 * Bridge extension. Zero dependencies: Node's http server plus our ~130-line
 * RFC6455 server (ws.mjs).
 *
 *   CLI → POST /command → daemon → WS /ext → extension → chrome.debugger → CDP
 *   extension → WS result → daemon → HTTP response → CLI
 *
 * The extension dials a fixed address (127.0.0.1:19825/ext) because its port is
 * compiled in, so this daemon must own that port. `webcli doctor` reports when
 * another bridge (opencli's daemon) is squatting on it.
 */
import { createServer } from "node:http";
import { attachWebSocket } from "./ws.mjs";
import { resolvePort } from "./lib/constants.mjs";

const PORT = resolvePort();
const HOST = "127.0.0.1";
const MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * 只在「daemon 刚起来、扩展还没重连」这个窄窗口里等扩展：命中这条错误才等，
 * 命令本身没派给扩展，所以重试不会重复执行；等满了还是没连上才报错。
 * 普通命令不受影响（不会因为扩展真的没开而白等）。
 */
const EXT_WAIT_MS = Number(process.env.WEBCLI_EXT_WAIT_MS ?? 5000);
const EXT_WAIT_POLL_MS = 100;

/** contextId → { ws, version, compatRange, lastSeenAt } */
const clients = new Map();
/** command id → { resolve, reject, timer, action, dispatched } */
const pending = new Map();

let commandSeq = 0;
let shutdownRequested = false;

const log = (...args) => {
  if (process.env.WEBCLI_QUIET === "1") return;
  process.stderr.write(`[webd] ${args.join(" ")}\n`);
};

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(payload);
}

/**
 * One extension per profile can be connected, and profiles do not upgrade at the
 * same speed: 2026-12-01 this machine had 1.0.27 and 1.0.22 dialled in at the
 * same time. `pickClient()` used to hand a command to whichever connected first,
 * so a run could land on the old build and fail with `Unknown action` (no
 * `close-owned-tab`) or drive a profile that has no tabs. Newest version wins.
 */
function versionRank(version) {
  return String(version ?? "")
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0)
    .reduce((acc, part) => acc * 1000 + part, 0);
}

function pickClient(contextId) {
  const live = [...clients.entries()].filter(([, c]) => c.ws.open);
  if (contextId) {
    const exact = live.find(([id]) => id === contextId);
    if (exact) return exact;
    return null;
  }
  const ranked = live.sort(([, a], [, b]) => versionRank(b.version) - versionRank(a.version) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
  return ranked[0] ?? null;
}

function settle(id, outcome) {
  const entry = pending.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(id);
  if (outcome.error) entry.reject(outcome.error);
  else entry.resolve(outcome.data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

class CommandFailure extends Error {
  constructor(message, { status = 400, errorCode } = {}) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
}

const extDisconnected = () =>
  new CommandFailure("Browser Bridge extension is not connected", { status: 503, errorCode: "extension_disconnected" });

async function dispatch(body) {
  let client = pickClient(typeof body.contextId === "string" ? body.contextId : undefined);
  if (!client && EXT_WAIT_MS > 0) {
    const deadline = Date.now() + EXT_WAIT_MS;
    while (!client && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, EXT_WAIT_POLL_MS));
      client = pickClient(typeof body.contextId === "string" ? body.contextId : undefined);
    }
  }
  if (!client) {
    throw extDisconnected();
  }
  const [contextId, connection] = client;
  const id = body.id ?? `webd-${++commandSeq}`;
  if (pending.has(id)) return pending.get(id).promise;

  const timeoutMs = typeof body.timeout === "number" && body.timeout > 0 ? body.timeout * 1000 : DEFAULT_TIMEOUT_MS;
  let entry;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      settle(id, { error: new CommandFailure(`command ${body.action ?? "?"} timed out after ${timeoutMs}ms`, { status: 408, errorCode: "command_timeout" }) });
    }, timeoutMs);
    entry = { resolve, reject, timer, action: body.action ?? "?", dispatched: false, promise: null };
  });
  entry.promise = promise;
  pending.set(id, entry);

  const frame = JSON.stringify({ ...body, id, contextId });
  try {
    connection.ws.send(frame);
    entry.dispatched = true;
  } catch (error) {
    settle(id, { error: new CommandFailure(`failed to dispatch: ${error.message}`, { status: 502, errorCode: "dispatch_failed" }) });
  }
  return promise;
}

async function handleHttp(req, res) {
  const origin = req.headers.origin;
  if (origin && !origin.startsWith("chrome-extension://")) {
    return json(res, 403, { ok: false, error: "cross-origin request blocked" });
  }
  const url = req.url ?? "/";
  const pathname = url.split("?")[0];

  if (req.method === "GET" && pathname === "/ping") {
    return json(res, 200, { ok: true }, origin ? { "access-control-allow-origin": origin } : {});
  }
  if (req.method === "GET" && pathname === "/status") {
    const live = [...clients.entries()].filter(([, c]) => c.ws.open);
    return json(res, 200, {
      ok: true,
      daemon: "webcli",
      pid: process.pid,
      uptime: Math.round(process.uptime()),
      port: PORT,
      extensionConnected: live.length > 0,
      profiles: live.map(([contextId, c]) => ({ contextId, version: c.version, compatRange: c.compatRange, lastSeenAt: c.lastSeenAt })),
      pending: pending.size,
    });
  }
  if (req.method === "POST" && pathname === "/shutdown") {
    json(res, 200, { ok: true });
    shutdownRequested = true;
    setTimeout(() => stop(0), 50);
    return;
  }
  if (req.method === "POST" && pathname === "/command") {
    if (!req.headers["x-webcli"] && !req.headers["x-opencli"]) {
      return json(res, 403, { ok: false, error: "missing X-Webcli header" });
    }
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      return json(res, 400, { ok: false, error: error.message });
    }
    if (!body || typeof body !== "object" || (!body.action && body.type !== "hello")) {
      return json(res, 400, { ok: false, error: "missing action" });
    }
    try {
      const result = await dispatch(body);
      return json(res, 200, result);
    } catch (error) {
      const failure = error instanceof CommandFailure ? error : new CommandFailure(error.message);
      return json(res, failure.status, { ok: false, error: failure.message, errorCode: failure.errorCode });
    }
  }
  return json(res, 404, { ok: false, error: "not found" });
}

const server = createServer((req, res) => {
  handleHttp(req, res).catch((error) => {
    try { json(res, 500, { ok: false, error: error.message }); } catch { /* socket gone */ }
  });
});

const wss = attachWebSocket(server, {
  path: "/ext",
  verify: ({ origin }) => !origin || origin.startsWith("chrome-extension://"),
});

wss.on("connection", (ws) => {
  let contextId = null;
  let heartbeat = null;

  ws.on("message", (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return log("ignoring malformed frame");
    }
    if (msg.type === "hello") {
      contextId = typeof msg.contextId === "string" ? msg.contextId : "default";
      clients.set(contextId, { ws, version: msg.version ?? null, compatRange: msg.compatRange ?? null, lastSeenAt: Date.now() });
      log(`extension connected (context=${contextId} v=${msg.version ?? "?"})`);
      heartbeat = setInterval(() => {
        const entry = clients.get(contextId);
        if (entry) entry.lastSeenAt = Date.now();
        if (!ws.open) return clearInterval(heartbeat);
        ws.ping();
      }, 15_000);
      return;
    }
    if (msg.type === "ping") return;
    if (msg.id && pending.has(msg.id)) settle(msg.id, { data: msg });
  });

  const drop = () => {
    if (heartbeat) clearInterval(heartbeat);
    if (contextId && clients.get(contextId)?.ws === ws) clients.delete(contextId);
    for (const [id, entry] of pending) {
      if (entry.dispatched) settle(id, { error: new CommandFailure("extension disconnected mid-command", { status: 502, errorCode: "extension_disconnected" }) });
    }
  };
  ws.on("close", drop);
  ws.on("error", drop);
});

function stop(code = 0) {
  for (const [id] of pending) settle(id, { error: new CommandFailure("daemon shutting down", { status: 503, errorCode: "daemon_shutdown" }) });
  for (const [, c] of clients) c.ws.close();
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 500).unref();
}

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    process.stderr.write(
      `[webd] port ${PORT} already in use — another bridge daemon is running.\n` +
        `[webd] If that is opencli: \`opencli daemon stop\` (or \`webcli daemon takeover\`), then retry.\n`,
    );
    process.exit(3);
  }
  process.stderr.write(`[webd] server error: ${error.message}\n`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT} (ws /ext)`);
  const parent = process.env.WEBCLI_DAEMON_PARENT;
  if (parent === "detach") process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, port: PORT }) + "\n");
});

process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));
