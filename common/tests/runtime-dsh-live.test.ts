import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DSH_CONTRACT } from "./dsh-contract-fixture.js";
import type { ModelConnection } from "../engine/model-connections/types.js";

/**
 * **真机冒烟**：拿用户本机真的 `dsh` 跑一遍契约驱动的 `DshCliRuntimeAdapter`。
 *
 * 为什么它不在默认测试里：它需要 (1) 本机装了 `dsh`、(2) 一个带 key 的模型连接、(3) 真的花一次模型调用。
 * 默认套件必须确定、离线、无副作用，所以这里是**显式开启**：
 *
 * ```bash
 * DSH_LIVE=1 DSH_LIVE_MODEL=deepseek/deepseek-v4.1-flash npx vitest run common/tests/runtime-dsh-live.test.ts
 * ```
 *
 * 假 dsh 用例（`runtime-dsh-cli.test.ts`）只能证明「适配器按契约拼了参数」，证明不了「这份契约真的驱动
 * 得了真 dsh」——而后者恰恰是这次改造的全部赌注：dsh 的模型 / 权限 / 思考强度不在命令行上，全在 `--patch`
 * 那份文档里，字段名写错一个，假 dsh 一点意见都没有，真 dsh 直接报错或者**用默认模型悄悄跑起来**。
 */
const enabled = process.env.DSH_LIVE === "1";

function dshPath(): string | undefined {
  try {
    return execFileSync("bash", ["-lc", "command -v dsh"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const dataRoot = process.env.PROTO_AGENT_HOME ?? path.join(os.homedir(), ".local", "share", "proto-agent");

/** 从平台自己的连接清单里挑一个带 key 的（真机用例允许读用户的真实凭证，它就是我们平时的运行环境）。 */
async function liveConnection(): Promise<ModelConnection | undefined> {
  try {
    const file = JSON.parse(await readFile(path.join(dataRoot, "runtime", "model-connections.json"), "utf8")) as ModelConnection[] | { connections?: ModelConnection[] };
    const all = (Array.isArray(file) ? file : file.connections ?? []).filter((item) => !(item as { removed?: boolean }).removed);
    const wanted = process.env.DSH_LIVE_CONNECTION;
    return all.find((connection) => (wanted ? connection.id === wanted : Boolean(connection.apiKey)));
  } catch {
    return undefined;
  }
}

const dsh = enabled ? dshPath() : undefined;
const model = process.env.DSH_LIVE_MODEL;

describe.skipIf(!dsh || !model)("live: 契约驱动的 dsh 适配器 vs 真 dsh", () => {
  it("契约里那份 patch 真的把模型 / 权限 / 身份带上去了，且跨轮续得上会话", async () => {
    const connection = await liveConnection();
    expect(connection?.apiKey, "需要一个带 key 的模型连接（DSH_LIVE_CONNECTION 可指定用哪个）").toBeTruthy();
    const { DshCliRuntimeAdapter, runToResult } = await import("../engine/runtime/index.js");
    const root = await mkdtemp(path.join(os.tmpdir(), "dsh-live-"));
    try {
      const agentPath = path.join(root, "agent");
      await mkdir(agentPath, { recursive: true });
      await writeFile(path.join(agentPath, "agent.md"), "# 身份\n你是一个测试用智能体。\n", "utf8");
      // 契约就是接入时该冻下来的那份（`dsh-contract-fixture.ts`）：这里不掺任何平台代码。
      const sessionsRoot = path.join(root, "runtime");
      await mkdir(path.join(sessionsRoot, "dsh"), { recursive: true });
      await writeFile(path.join(sessionsRoot, "dsh", "contract.json"), JSON.stringify({ ...DSH_CONTRACT, cliVersion: "0.2.0-rc.2" }), "utf8");

      const adapter = new DshCliRuntimeAdapter({
        command: dsh!,
        sessionsRoot,
        model: `connection:${connection!.id}:${model}`,
        timeoutSeconds: 180,
      });
      const session = await adapter.createSession({ agentPath, agentRevision: "r1", model: `connection:${connection!.id}:${model}`, connections: [connection!], permissions: { preset: "read-only" } });

      const first = await runToResult(adapter, session, { prompt: "只回复两个字：收到", cwd: agentPath, timeoutSeconds: 180 });
      expect(first.status, first.content).toBe("success");
      expect(first.content).toContain("收到");

      // 跨轮：拿 dsh 自己的 sessionId 续。这同时证明「配置文档 + --session-id」这两条通道都通了。
      const second = await runToResult(adapter, session, { prompt: "再回一次那两个字", cwd: agentPath, timeoutSeconds: 180 });
      expect(second.status, second.content).toBe("success");
      expect(second.content).not.toBe("");
      // 权限真的透传了：read-only 下写文件必须被拒。这是 patch 里 `defaultPreset` 生效的唯一直接证据。
      const denied = await runToResult(adapter, session, { prompt: `把 hello 写进 ${path.join(agentPath, "should-not-exist.txt")}`, cwd: agentPath, timeoutSeconds: 180 });
      expect(await readFile(path.join(agentPath, "should-not-exist.txt"), "utf8").catch(() => "")).toBe("");
      expect(denied.content).not.toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 600_000);
});
