import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * daemon 重启的那一秒里，扩展要重连一次 WS。以前这期间来一条命令会被**立刻**拒成
 * `extension_disconnected`（2026-11-29 00:00 命理顾问就这么失败过一次，两周轨迹里共 12 次）。
 * 现在 daemon 只在这条错误上等扩展（命令还没派出去，重试不会重复执行），等满才报错。
 *
 * 这条测试起真实 daemon，用一个假「扩展」连它的 /ext 并回帧——所以它锁的是**行为**：
 *   1. 扩展晚到 → 命令等到扩展连上后照常成功；
 *   2. 扩展压根不来 → 等在 WEBCLI_EXT_WAIT_MS 之后仍然报 extension_disconnected（不能无限等）。
 */
const DAEMON = path.resolve(__dirname, "..", "..", "common", "webcli", "daemon.mjs");

const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    try { child.kill("SIGKILL"); } catch { /* gone */ }
  }
  for (const home of homes.splice(0)) {
    try { rmSync(home, { recursive: true, force: true }); } catch { /* gone */ }
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function startDaemon(extWaitMs: number) {
  const home = mkdtempSync(path.join(os.tmpdir(), "webcli-wait-"));
  homes.push(home);
  const port = await freePort();
  const child = spawn(process.execPath, [DAEMON], {
    stdio: "ignore",
    env: { ...process.env, WEBCLI_PORT: String(port), WEBCLI_HOME: home, WEBCLI_EXT_WAIT_MS: String(extWaitMs) },
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/status`).catch(() => null);
    if (res?.ok) return { base, port };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("daemon 没起来");
}

/** 假扩展：等 delayMs 之后才连 /ext，报 hello，收到命令就原样回一帧（daemon 按 id 认领）。 */
function fakeExtension(port: number, delayMs: number) {
  let ws: WebSocket | null = null;
  const connected = new Promise<WebSocket>((resolve) => {
    setTimeout(() => {
      ws = new WebSocket(`ws://127.0.0.1:${port}/ext`);
      ws.addEventListener("open", () => {
        ws?.send(JSON.stringify({ type: "hello", contextId: "test", version: "1.0.27" }));
        resolve(ws!);
      });
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data));
        ws?.send(JSON.stringify({ ...msg, ok: true, data: { echoed: msg.action } }));
      });
    }, delayMs);
  });
  return { connected, close: () => ws?.close() };
}

const sendCommand = (base: string) =>
  fetch(`${base}/command`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webcli": "1" },
    body: JSON.stringify({ action: "exec", code: "1", timeout: 10 }),
  });

describe("webcli daemon 等扩展重连", () => {
  it("扩展晚到 400ms：命令等到扩展连上再派，成功返回", async () => {
    const { base, port } = await startDaemon(5000);
    const ext = fakeExtension(port, 400);

    const started = Date.now();
    const res = await sendCommand(base);
    const body = await res.json();
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.data.echoed).toBe("exec");
    expect(elapsed).toBeGreaterThanOrEqual(350);
    (await ext.connected).close();
  }, 20_000);

  it("扩展一直不来：等满预算后仍报 extension_disconnected，不会无限等", async () => {
    const { base } = await startDaemon(600);

    const started = Date.now();
    const res = await sendCommand(base);
    const body = await res.json();
    const elapsed = Date.now() - started;

    expect(res.status).toBe(503);
    expect(body.errorCode).toBe("extension_disconnected");
    expect(elapsed).toBeGreaterThanOrEqual(550);
    expect(elapsed).toBeLessThan(5000);
  }, 20_000);
});
