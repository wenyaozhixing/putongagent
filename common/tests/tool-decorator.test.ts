import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { applyToolPool } from "../engine/runtime/tool-pool.js";
import type { PoolableTool } from "../engine/runtime/tool-pool.js";
import { applyToolBackground } from "../engine/runtime/tool-background.js";
import { installToolDecorator, isDecoratedTool, toolDecoratorInstalled } from "../engine/runtime/tool-decorator.js";

/**
 * 这一组测试盯的只有一件事：**装饰层活不活得过 pi 每轮的工具重建**。
 *
 * 2026-11-06 首版把 `state.tools = applyToolBackground(...)` 写了一次，pi 在每轮请求前用注册表里的
 * 原件重建 `state.tools`（`_preparePromptAndToolLoadout → _applyToolLoadout`），包装被整体覆盖，
 * 功能上线后零生效，而当时的单测全绿——因为它只测了「直接调 applyToolBackground」。
 * 所以这里用**真实的 `Agent`** 复刻 pi 的重建动作（`agent.state.tools = registry`），断言重建之后
 * 读到的仍然是包装版。
 */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function registryTool(name: string, run: (...args: unknown[]) => Promise<unknown>): PoolableTool {
  return { name, execute: run as PoolableTool["execute"] };
}

function agentWith(tools: PoolableTool[]): Agent {
  // `streamFn` 不会在这里被调用（不真跑一轮）：只借 `Agent` 的 `state.tools` 语义。
  const agent = new Agent({ streamFn: (() => { throw new Error("unused in tests"); }) as never });
  agent.state.tools = tools as never;
  return agent;
}

async function runtimeRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "tool-decorator-"));
}

describe("installToolDecorator", () => {
  it("pi 用注册表原件重建 tools 之后，读到的仍是包装版", async () => {
    const root = await runtimeRoot();
    const slow = registryTool("bash", async () => {
      await sleep(300);
      return { content: [{ type: "text", text: "done" }], details: {} };
    });
    const other = registryTool("read", async () => ({ content: [], details: {} }));
    const agent = agentWith([slow, other]);

    expect(installToolDecorator(agent, (list) => applyToolBackground(list, { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" }))).toBe(true);
    expect(isDecoratedTool(agent.state.tools[0])).toBe(true);

    // 复刻 pi 的重建：注册表里的原件整体赋回去。
    agent.state.tools = [slow, other] as never;
    const rebuilt = agent.state.tools as unknown as PoolableTool[];

    expect(rebuilt[0]).not.toBe(slow);
    expect(isDecoratedTool(rebuilt[0])).toBe(true);
    // 非 shell 工具原样放回（同一个引用），不因这道闸门多一层包装。
    expect(rebuilt[1]).toBe(other);

    // 包装真的还在生效：跑过闸门就转后台并登记任务。
    const result = (await rebuilt[0]!.execute("call-1", { command: "npm run build" })) as { details?: Record<string, unknown> };
    expect(result.details?.backgrounded).toBe(true);
    const store = JSON.parse(await readFile(path.join(root, "jobs.json"), "utf8")) as { jobs: { title: string }[] };
    expect(store.jobs).toHaveLength(1);
    // 标题就是命令本身，不带「命令转后台：」前缀（2026-11-07 用户要求去掉）。
    expect(store.jobs[0]?.title).toBe("npm run build");
    // 状态必须落成 running：否则界面/CLI 对着一条正在跑的命令显示「排队中」。
    const state = JSON.parse(await readFile(path.join(root, "job-state.json"), "utf8")) as {
      state: Record<string, { phase?: string; startedAt?: string }>;
    };
    const status = Object.values(state.state)[0];
    expect(status?.phase).toBe("running");
    expect(status?.startedAt).toEqual(expect.any(String));
  });

  it("反复读同一批原件返回同一份包装（并发池的信号量不会每轮被重置）", async () => {
    const root = await runtimeRoot();
    const tool = registryTool("bash", async () => ({ content: [], details: {} }));
    const agent = agentWith([tool]);
    installToolDecorator(agent, (list) => applyToolPool(applyToolBackground(list, { maxSeconds: 1, runtimeRoot: root, sessionId: "s1", agent: "a1" }), { limit: 4 }).tools);

    const first = agent.state.tools as unknown as PoolableTool[];
    const second = agent.state.tools as unknown as PoolableTool[];
    expect(second[0]).toBe(first[0]);
  });

  it("重复安装不会叠第二层（否则同一个命令会被包两次）", async () => {
    const root = await runtimeRoot();
    let runs = 0;
    const tool = registryTool("bash", async () => {
      runs += 1;
      await sleep(300);
      return { content: [{ type: "text", text: "done" }], details: {} };
    });
    const agent = agentWith([tool]);
    const decorate = (list: readonly PoolableTool[]) => applyToolBackground(list, { maxSeconds: 0.05, runtimeRoot: root, sessionId: "s1", agent: "a1" });

    installToolDecorator(agent, decorate);
    installToolDecorator(agent, decorate);
    const [wrapped] = agent.state.tools as unknown as PoolableTool[];
    const result = (await wrapped!.execute("call-1", { command: "npm install" })) as { content: { text: string }[] };

    expect(result.content[0]?.text).toContain("转到后台");
    expect(runs).toBe(1);
    const store = JSON.parse(await readFile(path.join(root, "jobs.json"), "utf8")) as { jobs: unknown[] };
    expect(store.jobs).toHaveLength(1);
  });

  it("宿主被换掉（新 state）能被认出来并重装", async () => {
    const root = await runtimeRoot();
    const tool = registryTool("bash", async () => ({ content: [], details: {} }));
    const agent = agentWith([tool]);
    const decorate = (list: readonly PoolableTool[]) => applyToolBackground(list, { maxSeconds: 1, runtimeRoot: root, sessionId: "s1", agent: "a1" });

    expect(toolDecoratorInstalled(agent)).toBe(false);
    installToolDecorator(agent, decorate);
    expect(toolDecoratorInstalled(agent)).toBe(true);

    // pi 换 agent 对象 = 换 state 对象：装饰层跟着没了，`toolDecoratorInstalled` 必须报 false（adapter 每轮据此重装）。
    const replacement = agentWith([tool]);
    expect(toolDecoratorInstalled(replacement)).toBe(false);
    expect(installToolDecorator(replacement, decorate)).toBe(true);
    expect(toolDecoratorInstalled(replacement)).toBe(true);
  });

  it("排队时间不算「命令跑了多久」：池在外、闸门在内", async () => {
    const root = await runtimeRoot();
    let secondStartedAt = 0;
    const slow = registryTool("bash", async (_toolCallId: unknown, raw: unknown) => {
      const args = raw as { command: string };
      if (args.command === "first") await sleep(150);
      else {
        secondStartedAt = Date.now();
        await sleep(20);
      }
      return { content: [{ type: "text", text: args.command }], details: {} };
    });
    const agent = agentWith([slow]);
    // 池上限 1 + 闸门 0.2s：第二条命令在槽位上排了 150ms 才真正开跑（第一条自己只跑 150ms，不转后台）。
    installToolDecorator(agent, (list) =>
      applyToolPool(applyToolBackground(list, { maxSeconds: 0.2, runtimeRoot: root, sessionId: "s1", agent: "a1" }), { limit: 1 }).tools,
    );
    const [wrapped] = agent.state.tools as unknown as PoolableTool[];

    const first = wrapped!.execute("call-1", { command: "first" });
    await sleep(20);
    const startedAt = Date.now();
    const second = (await wrapped!.execute("call-2", { command: "second" })) as { content: { text: string }[]; details?: Record<string, unknown> };
    await first;

    // 排队 150ms 但自己只跑了 20ms：不该被判成「超过闸门」而转后台。
    expect(Date.now() - startedAt).toBeGreaterThan(120);
    expect(secondStartedAt).toBeGreaterThan(0);
    expect(second.details?.backgrounded).toBeUndefined();
    expect(second.content[0]?.text).toBe("second");
  });
});
