import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * **真机冒烟**：拿用户本机真的 `dsh`（`--profile acp`）跑一遍我们的 `AcpRuntimeAdapter`。
 *
 * 为什么它不在默认测试里：它需要 (1) 本机装了 `dsh`、(2) 那个 dsh 有可用的模型凭证、
 * (3) 真的花一次模型调用。默认套件必须确定、离线、无副作用，所以这里是**显式开启**：
 *
 * ```bash
 * ACP_LIVE=1 npx vitest run common/tests/runtime-acp-live.test.ts
 * ```
 *
 * 改 `adapters/acp.ts` 之后跑一次它——手写 JSON-RPC 最怕的是「假 agent 全过、真 agent 不通」
 * （比如 `session/new` 的返回形状、`configOptions` 的实际字段、通知方法名）。2026-10 这次就是靠它
 * 抓到的：`reasoning_effort` 的 `category` 是 `thought_level` 而不是 `model`，且真 agent 接受
 * 会话中途改模型。
 */
const enabled = process.env.ACP_LIVE === "1";

function dshPath(): string | undefined {
  try {
    return execFileSync("bash", ["-lc", "command -v dsh"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const dsh = enabled ? dshPath() : undefined;

describe.skipIf(!dsh)("live: ACP 适配器 vs 真 dsh --profile acp", () => {
  it("握手 → 身份注入 → 正文 → 多轮 → 会话中途换模型", async () => {
    const { AcpRuntimeAdapter, runToResult } = await import("../engine/runtime/index.js");
    const root = await mkdtemp(path.join(os.tmpdir(), "acp-live-"));
    try {
      const agentPath = path.join(root, "agent");
      await mkdir(agentPath, { recursive: true });
      await writeFile(path.join(agentPath, "agent.md"), "# 身份\n你是一个测试用智能体。\n", "utf8");
      const adapter = new AcpRuntimeAdapter({ sessionsRoot: path.join(root, "runtime"), command: dsh!, args: ["--profile", "acp"], timeoutSeconds: 120 });
      const session = await adapter.createSession({ agentPath, agentRevision: "r1", connections: [], permissions: { preset: "danger-full-access" } });
      const events: string[] = [];
      adapter.subscribe(session, (event) => events.push(event.type));

      const first = await runToResult(adapter, session, { prompt: "只回复两个字：收到", cwd: agentPath, timeoutSeconds: 120 });
      expect(first.status).toBe("success");
      expect(first.content.trim()).not.toBe("");
      expect(events).toContain("message_delta");
      // 握手真的成功了：agent 自报身份，且平台拿到了它自己的会话 id 与配置项。
      expect(session.providerMetadata?.acpSessionId).toBeTruthy();
      expect((session.providerMetadata?.acpClient as { name?: string } | undefined)?.name).toBeTruthy();

      // 多轮走同一个长驻进程；会话中途换模型 / 思考强度要能落到 agent 的会话配置上。
      session.providerMetadata = { ...session.providerMetadata, model: "deepseek-official/deepseek-v4-pro" };
      session.thinkingEffort = "max";
      const second = await runToResult(adapter, session, { prompt: "再说一次那两个字", cwd: agentPath, timeoutSeconds: 120 });
      expect(second.status).toBe("success");
      expect((session.providerMetadata?.acpAppliedConfig as unknown[] | undefined) ?? []).not.toHaveLength(0);
      await adapter.abort(session).catch(() => {});
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
});
