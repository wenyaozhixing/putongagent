import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PiSdkRuntimeAdapter } from "../engine/runtime/adapters/pi-sdk.js";
import type { ModelConnection } from "../engine/model-connections/types.js";
import type { AgentEvent, RuntimeContext, RuntimeSession } from "../engine/runtime/types.js";

/**
 * 端到端：**主线真的派了一个子代理**，子会话真的落在盘上。
 *
 * 单测（`subagent.test.ts`）验的是平台策略（配额、排队、结果格式）；这一条验的是装配——工具是否注册、
 * 子会话是否复用同一套装配、`subagent` 是否真的不在子会话工具集里，以及**派出去之后主线真的不等它**
 * （后台任务模型：子代理跑完靠「后台结果回插」把结论送回会话）。
 *
 * 桩件只有一个假 provider，按调用次数扮演角色：第一次回一个 `subagent` 工具调用，第二次（子会话）回结论，
 * 第三次（主线）收尾。
 */
let root: string;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "subagent-session-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const CHILD_SUMMARY = "status: ok\nsummary: 子会话干完了\nartifacts:\n- tmp/child.ts";

async function serveParentThenChildThenParent(): Promise<{ baseUrl: string; calls: () => number; close: () => Promise<void> }> {
  let calls = 0;
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  let dispatched = false;
  const reply = (response: import("node:http").ServerResponse, body: string): void => {
    calls += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });
    // 子会话的工具清单里没有 `subagent`（`excludeTools`），而主线的历史里一定有那次调用的名字——
    // 这是唯一稳的判据：只看任务原文的话，主线第二次往返（历史里带着工具参数）也会被当成子会话。
    if (body.includes("去数一下") && !body.includes('"name":"subagent"')) {
      // 子会话：按提示词要求的格式交差。
      response.write(chunk({ content: CHILD_SUMMARY }, null));
      response.write(chunk({}, "stop"));
    } else if (!dispatched) {
      // 主线：派活（这正是模型会做的事）。
      dispatched = true;
      response.write(
        chunk(
          { tool_calls: [{ index: 0, id: "call_sub", type: "function", function: { name: "subagent", arguments: JSON.stringify({ task: "去数一下 common 下有几个文件", title: "数文件" }) } }] },
          null,
        ),
      );
      response.write(chunk({}, "tool_calls"));
    } else {
      response.write(chunk({ content: "主线收尾" }, null));
      response.write(chunk({}, "stop"));
    }
    response.write("data: [DONE]\n\n");
    response.end();
  };
  const server = createServer((request, response) => {
    // 角色按**请求内容**分，不能按调用次数：改成后台任务模型之后，主线和子会话的往返是交错的
    // （主线派完活立刻继续下一次往返，子会话同时在自己的上下文里跑）。
    let body = "";
    request.on("data", (data) => { body += String(data); });
    request.on("end", () => reply(response, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, calls: () => calls, close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); } };
}

async function waitFor(predicate: () => boolean, timeoutMs = 20000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for events");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("PiSdkRuntimeAdapter subagent", () => {
  it("派出一个落盘的子会话，主线只拿到一条结论", async () => {
    const provider = await serveParentThenChildThenParent();
    try {
      // 开关走真实的配置文件（`runtime/settings.json`），与线上同一条读取路径。
      await writeFile(path.join(root, "settings.json"), JSON.stringify({ tools: { subagents: { enabled: true } } }));
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root, timeoutSeconds: 120 });
      const connection = { id: "sub", name: "SubProvider", baseUrl: provider.baseUrl, apiKey: "k", createdAt: "", updatedAt: "" } as unknown as ModelConnection;
      // `sessionId` 就是「叫醒谁」：没有它，子代理只能退回「在本回合等它回来」（见 `subagent.ts` 的 background）。
      const context = { agentPath: root, agentRevision: "rev-1", sessionId: "parent-s1", connections: [connection], model: "connection:sub:m" } as unknown as RuntimeContext;
      const session = await adapter.createSession(context);
      const events: AgentEvent[] = [];
      adapter.subscribe(session, (event) => events.push(event));

      void adapter.send(session, { type: "text", text: "派个活" }).catch(() => undefined);
      await waitFor(() => events.some((event) => event.type === "agent_completed" || event.type === "agent_error"));

      const tools = events.filter((event) => event.type === "tool_completed") as { tool: string; output: unknown; isError?: boolean }[];
      const call = tools.find((event) => event.tool === "subagent");
      expect(call, "主线应当真的调到了 subagent 工具").toBeDefined();
      const output = typeof call!.output === "string" ? call!.output : JSON.stringify(call!.output);
      // 派出去就返回：这条回执里**没有结论**，只有后台任务编号（结论稍后自己回来）。
      expect(output).toContain("[background]");
      expect(output).toContain("子代理已派出");
      expect(output).not.toContain("子会话干完了");
      // 主线派完活就继续往下走（不再被那个子代理占住），并且在子代理回来之前就收尾了。
      const parentText = events.filter((event) => event.type === "message_delta") as { text?: string }[];
      expect(parentText.map((event) => event.text ?? "").join("")).toContain("主线收尾");
      // 派出去的东西登记成一条 attached 后台任务，并**自己收尾**（等待器随后叫醒会话；
      // 这个装配里没有等待器，所以只看落盘的那份「已打钩」状态）。
      const jobs = JSON.parse(await readFile(path.join(root, "jobs.json"), "utf8")) as { jobs: Array<{ id: string; attached?: boolean; sessionId: string }> };
      const job = jobs.jobs.find((entry) => entry.sessionId === "parent-s1");
      expect(job?.attached, "子代理必须登记成 attached 后台任务（等待器不重 spawn、界面算在跑）").toBe(true);
      const jobId = job!.id;
      await waitFor(() => {
        try {
          const state = JSON.parse(require("node:fs").readFileSync(path.join(root, "job-state.json"), "utf8")) as { state?: Record<string, { signaled?: boolean }> };
          return state.state?.[jobId]?.signaled === true;
        } catch {
          return false;
        }
      });
      const log = await readFile(path.join(root, "jobs", `${jobId}.log`), "utf8");
      expect(log).toContain("子会话干完了");
      expect(log).toContain("tmp/child.ts");

      // 子会话真的落盘了：`<父会话目录>/subagents/<id>.<slug>/`，里面是合法 JSONL。
      const parentDir = path.join(root, "pi-sdk", "sessions", session.id, "subagents");
      const subdirs = await readdir(parentDir);
      expect(subdirs).toHaveLength(1);
      expect(subdirs[0]).toContain("数文件");
      const files = await readdir(path.join(parentDir, subdirs[0]!));
      const jsonl = files.find((file) => file.endsWith(".jsonl"));
      expect(jsonl, "子会话必须以 JSONL 落盘，否则无从审计").toBeDefined();
      const lines = (await readFile(path.join(parentDir, subdirs[0]!, jsonl!), "utf8")).trim().split("\n");
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();

      await adapter.disposeSession(session.id);
    } finally {
      await provider.close();
      await rm(path.join(root, "settings.json"), { force: true });
    }
  }, 60000);

  it("默认开着（不写配置也有 subagent）；显式关掉时工具清单里就没有它（不占上下文）", async () => {
    const toolNames = async (): Promise<string[]> => {
      const adapter = new PiSdkRuntimeAdapter({ sessionsRoot: root });
      const session = await adapter.createSession({ agentPath: root, agentRevision: "rev-1", connections: [] } as unknown as RuntimeContext);
      const handle = (adapter as unknown as { handles: Map<string, { agentSession: { getActiveToolNames(): string[] } }> }).handles.get(session.id);
      expect(handle).toBeDefined();
      const names = handle!.agentSession.getActiveToolNames();
      await adapter.disposeSession(session.id);
      return names;
    };

    expect(await toolNames(), "缺省应当开着").toContain("subagent");

    await writeFile(path.join(root, "settings.json"), JSON.stringify({ tools: { subagents: { enabled: false } } }));
    try {
      expect(await toolNames()).not.toContain("subagent");
    } finally {
      await rm(path.join(root, "settings.json"), { force: true });
    }
  }, 60000);
});
