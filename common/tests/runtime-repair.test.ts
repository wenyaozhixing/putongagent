import path from "node:path";
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createRuntimeRoutes } from "../server/routes/runtime.js";
import { RuntimeRegistry } from "../engine/runtime/registry.js";
import type { ApiDependencies } from "../server/http.js";
import type { RuntimeAdapter } from "../engine/runtime/types.js";
import type { Route } from "../server/router.js";

const RUNTIME_ROOT = "/data/runtime";
const META_ROOT = "/workspace/agents/meta-agent";

/**
 * 诊断 + 「让元智能体修」这两条路由。
 *
 * 为什么要专门测：它们是 `claude-acp` 起不来时**唯一**的结构化出口（`/diagnose` 说清哪一环断了，
 * `/repair` 把这个环境问题交给元智能体）。两者都以"平台自己写不进代码的知识"为前提，所以判据必须
 * 硬：诊断不通过才允许修、修的人拿到的落点文件与硬门槛不能被改掉。
 */
function fakeAdapter(name: string, healthy = true): RuntimeAdapter {
  const notUsed = (what: string) => (): never => { throw new Error(`不该调 ${what}`); };
  return {
    name,
    capabilities: () => ({ sessionResume: false, cancel: false }),
    healthCheck: async () => healthy,
    createSession: notUsed("createSession") as never,
    resumeSession: notUsed("resumeSession") as never,
    send: notUsed("send") as never,
    subscribe: notUsed("subscribe") as never,
    abort: notUsed("abort") as never,
    disposeSession: notUsed("disposeSession") as never,
  };
}

interface HarnessOptions {
  /** 「设置 → 运行时」里的 claude 路径（默认指向一个不存在的文件 = 诊断必然不通过）。 */
  claude?: string;
  defaultProvider?: string;
  /** 运行时自己判的健康（`healthCheck`）：默认 true。 */
  healthy?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const runtimes = new RuntimeRegistry();
  runtimes.register(fakeAdapter("claude-acp", options.healthy ?? true));
  runtimes.register(fakeAdapter("pi-sdk", true));
  const created: Array<Record<string, unknown>> = [];
  const sent: Array<{ id: string; prompt: string }> = [];
  const deps = {
    runtimes,
    runtimeProfile: { provider: options.defaultProvider ?? "pi-sdk", providers: ["claude-acp", "pi-sdk"] },
    platformInfo: { runtimeRoot: RUNTIME_ROOT },
    // 驱动那一环固定为"在"（顺序无关的路径即可）：这些用例关心的是它**后面**那几环。
    runtimeCommands: { read: () => ({ "claude-acp": process.execPath, claude: options.claude ?? path.join(RUNTIME_ROOT, "nowhere", "claude") }) },
    agents: { load: async (name: string) => ({ name, root: META_ROOT, revision: "rev-1" }) },
    sessions: {
      create: async (opts: Record<string, unknown>) => { created.push(opts); return { id: `s${created.length}` }; },
      startSend: async (id: string, prompt: string) => { sent.push({ id, prompt }); return { id }; },
    },
  } as unknown as ApiDependencies;
  const routes = createRuntimeRoutes(deps);
  const route = (method: string, suffix: string): Route => routes.find((entry) => entry.method === method && entry.path === `/api/runtime/:name/${suffix}`)!;
  const call = (method: string, suffix: string, name: string) => route(method, suffix).handler({ request: undefined as unknown as IncomingMessage, url: new URL(`http://local/api/runtime/${name}/${suffix}`), params: { name } });
  return { created, sent, call };
}

describe("GET /api/runtime/:name/diagnose", () => {
  it("说清楚是哪一环断了（而不是一句 Internal error）", async () => {
    const { call } = harness();
    const diagnosis = await call("GET", "diagnose", "claude-acp") as { ok: boolean; steps: Array<{ id: string; status: string }>; summary: string };
    expect(diagnosis.ok).toBe(false);
    expect(diagnosis.steps.map((step) => step.id)).toEqual(["driver", "claude", "shim", "version", "env", "sdkDefault"]);
    expect(diagnosis.steps.find((step) => step.id === "claude")?.status).toBe("missing");
    expect(diagnosis.summary).toContain("Claude Code 本体");
  });

  it("claude 指到真跑得起来的可执行文件时判 ok（是的，用 node 冒充：`--version` 会输出东西）", async () => {
    const { call } = harness({ claude: process.execPath });
    const diagnosis = await call("GET", "diagnose", "claude-acp") as { ok: boolean };
    expect(diagnosis.ok).toBe(true);
  });

  it("别的运行时直接拒绝，而不是给一份半截诊断", async () => {
    const { call } = harness();
    await expect(call("GET", "diagnose", "codex")).rejects.toThrow(/只有「claude-acp」/);
  });
});

describe("POST /api/runtime/:name/repair", () => {
  it("诊断不通过时开一条元智能体会话，把落点文件、硬门槛、边界一起交出去", async () => {
    const { call, created, sent } = harness();
    const result = await call("POST", "repair", "claude-acp") as { sessionId: string; diagnosis: { ok: boolean } };
    expect(result.diagnosis.ok).toBe(false);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ agent: "meta-agent", runtime: "pi-sdk", permissions: { preset: "danger-full-access" } });
    expect(sent[0].prompt).toContain(path.join(RUNTIME_ROOT, "runtime-commands.json"));
    expect(sent[0].prompt).toContain("/api/runtime/claude-acp/diagnose");
    expect(sent[0].prompt).toContain("不要改平台代码");
  });

  it("各项都通时不开会话（没有可修的东西，别浪费一轮）", async () => {
    const { call, created } = harness({ claude: process.execPath });
    await expect(call("POST", "repair", "claude-acp")).rejects.toThrow(/没有可修的东西/);
    expect(created).toEqual([]);
  });

  // 0.1.47 之前的僵局：诊断全绿 → 409「没有可修的东西」，而会话仍然 `Internal error`。
  // 诊断只看到“传参”那一层，握手/鉴权/模型链路都在它后面；运行时自己判不健康就得能交出去。
  it("诊断全绿但运行时自己判不健康时照样交出去（诊断管不到握手/鉴权/模型链路）", async () => {
    const { call, created } = harness({ claude: process.execPath, healthy: false });
    const result = await call("POST", "repair", "claude-acp") as { diagnosis: { ok: boolean } };
    expect(result.diagnosis.ok).toBe(true);
    expect(created).toHaveLength(1);
  });

  it("默认运行时就是坏掉的那个时改用别的（否则要修的那个正好是跑不起来的那个）", async () => {
    const { call, created } = harness({ defaultProvider: "claude-acp" });
    await call("POST", "repair", "claude-acp");
    expect(created[0].runtime).toBe("pi-sdk");
  });

  it("别的运行时直接拒绝（它们的修法就是「把那条命令装好」，没有可探的东西）", async () => {
    const { call, created } = harness();
    await expect(call("POST", "repair", "codex")).rejects.toThrow(/只有「claude-acp」/);
    expect(created).toEqual([]);
  });
});
