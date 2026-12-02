/**
 * CLI ⇄ daemon transport: one place that knows how to talk to the bridge and
 * how to keep it alive. Every command the extension understands is a thin
 * wrapper here so callers never build raw frames.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paths, resolvePort } from "./constants.mjs";

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = resolvePort();
const BASE = `http://127.0.0.1:${PORT}`;
let seq = 0;

export async function status() {
  try {
    const res = await fetch(`${BASE}/status`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function daemonPid() {
  if (!existsSync(paths.pid)) return null;
  const pid = Number(readFileSync(paths.pid, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export async function ensureDaemon() {
  const live = await status();
  if (live) return live;
  const pid = daemonPid();
  if (pid) {
    // Process exists but is not answering yet — give it a moment.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const again = await status();
      if (again) return again;
    }
  }
  mkdirSync(paths.home, { recursive: true });
  const out = openSync(paths.log, "a");
  const child = spawn(process.execPath, [path.join(HERE, "daemon.mjs")], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, WEBCLI_QUIET: "0" },
  });
  child.unref();
  writeFileSync(paths.pid, String(child.pid));
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const info = await status();
    if (info) return info;
  }
  throw new Error(`daemon did not start; see ${paths.log}`);
}

export async function stopDaemon() {
  const info = await status();
  if (!info) {
    if (existsSync(paths.pid)) {
      try { unlinkSync(paths.pid); } catch { /* ignore */ }
    }
    return { ok: true, stopped: false };
  }
  await fetch(`${BASE}/shutdown`, { method: "POST", signal: AbortSignal.timeout(2000) }).catch(() => {});
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (!(await status())) break;
  }
  if (existsSync(paths.pid)) {
    try { unlinkSync(paths.pid); } catch { /* ignore */ }
  }
  return { ok: true, stopped: true };
}

/**
 * Send one command to the extension. `session` keeps a lease so repeated calls
 * reuse the same tab; `surface: "browser"` keeps that tab around between runs
 * (adapter surface closes it, which costs a fresh tab every search).
 */
const ACTION_TIMEOUT = { navigate: 30, exec: 30, cdp: 10, "insert-text": 15, bind: 20, tabs: 20 };

export async function command(body, { timeout } = {}) {
  timeout = timeout ?? ACTION_TIMEOUT[body.action] ?? 30;
  await ensureDaemon();
  const id = `${Date.now().toString(36)}-${++seq}`;
  const res = await fetch(`${BASE}/command`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webcli": "1" },
    body: JSON.stringify({ ...body, id, timeout }),
    signal: AbortSignal.timeout((timeout + 10) * 1000),
  });
  const payload = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || payload.ok === false) {
    const error = new Error(payload.error || `command failed (HTTP ${res.status})`);
    error.errorCode = payload.errorCode;
    throw error;
  }
  return payload;
}

export const navigate = (url, opts = {}, limits = {}) => command({ action: "navigate", url, ...opts }, limits);
export const exec = (code, opts = {}) => command({ action: "exec", code, ...opts });
export const insertText = (text, opts = {}) => command({ action: "insert-text", text, ...opts });
export const cdp = (cdpMethod, cdpParams = {}, opts = {}) => command({ action: "cdp", cdpMethod, cdpParams, ...opts });
export const tabs = (op, opts = {}) => command({ action: "tabs", op, ...opts });
/**
 * Close the tab this session owns instead of leaving it as a placeholder.
 *
 * `close-window` only *releases* the lease: the tab stays in the automation
 * window (parked on `about:blank` when it is the last one), so one CLI run per
 * tab never comes back — 2026-12-01 the shared window had 11 tabs and each one
 * is a renderer process. Extension ≥1.0.27 exposes `close-owned-tab`, which
 * removes it; older builds answer "Unknown action" and `releaseTab()` below
 * falls back to the lease release.
 */
export const closeOwnedTab = (opts = {}) => command({ action: "close-owned-tab", ...opts }, { timeout: 15 });
/** Release the lease only. The tab stays behind — used as a fallback. */
export const closeWindow = (opts = {}) => command({ action: "close-window", ...opts }, { timeout: 15 });
/**
 * End this run's lease and get rid of its tab if the extension can do that.
 * Never throws: cleanup must not turn a successful answer into a failure.
 * Returns how the tab was handled, or the error message for the log.
 */
export async function releaseTab(opts = {}) {
  try {
    const result = await closeOwnedTab(opts);
    return result?.data?.tabCleanup ?? "closed-owned-tab";
  } catch (error) {
    const message = error?.message ?? String(error);
    // <1.0.27: no such action. At least drop the lease so the tab is reusable.
    if (/unknown action/i.test(message)) {
      await closeWindow(opts).catch(() => undefined);
      return "released-lease";
    }
    return message;
  }
}
export const bind = (opts = {}) => command({ action: "bind", ...opts });
export const frames = (opts = {}) => command({ action: "frames", ...opts });

/** Evaluation result → the value the page returned. */
export const evalJson = async (code, opts = {}) => {
  const result = await exec(code, opts);
  return result?.data;
};
