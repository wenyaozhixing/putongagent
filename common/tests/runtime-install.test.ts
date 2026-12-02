import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeInstaller, preflightClaudeCommand } from "../server/runtime-install.js";
import { findInstalledCommand, getInstallSpec } from "../engine/runtime/provider-factory.js";
import { createRuntimeRoutes } from "../server/routes/runtime.js";
import { RuntimeRegistry } from "../engine/runtime/registry.js";
import type { CliInvocation } from "../../platforms/index.js";
import type { ApiDependencies } from "../server/http.js";
import type { RuntimeAdapter } from "../engine/runtime/types.js";
import type { Route } from "../server/router.js";

const roots: string[] = [];
function tempRoot(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "runtime-install-"));
  roots.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** 轮询到条件成立（安装是后台任务，测试不该靠固定 sleep 猜时间）。 */
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("条件在 1 秒内没有成立");
}

/**
 * 前置条件写死成"都在"：`claude-acp` 的安装除了 npm，还要求本机已经有 `claude`（它只是驱动层）。
 * 默认解析器要看真实机器，而测试不该依赖开发机上装了什么。
 */
function ready(overrides: Partial<ConstructorParameters<typeof RuntimeInstaller>[0]> = {}) {
  return { runtimeRoot: tempRoot(), resolveCommand: () => "/usr/bin/claude", resolveNpm: () => "/usr/bin/npm", ...overrides };
}

describe("RuntimeInstaller", () => {
  it("only offers installs for runtimes that declare an install spec", () => {
    const installer = new RuntimeInstaller(ready());
    expect(installer.status("claude-acp")).toMatchObject({ state: "available", package: "@agentclientprotocol/claude-agent-acp", version: "0.93.0" });
    // claude / dsh 这些是用户自己的 CLI，平台不替他们装。
    expect(installer.status("claude")).toBeUndefined();
    expect(installer.status("dsh")).toBeUndefined();
  });

  // 0.1.41 在 Windows 精简包上的实际故障：没装 claude、也没有 npm，界面挂着「接入」按钮，
  // 点了只得到一句「安装失败」。现在这两种情况都在点之前就说清，而且**不跑 npm**。
  it("reports a blocked prerequisite instead of attempting an install", () => {
    let ran = 0;
    const installer = new RuntimeInstaller(ready({ resolveCommand: () => undefined, run: async () => { ran += 1; } }));
    expect(installer.status("claude-acp")).toMatchObject({ state: "blocked", blockedBy: { missing: "claude", message: expect.stringContaining("Claude Code") } });
    expect(installer.install("claude-acp")).toMatchObject({ state: "blocked", blockedBy: { missing: "claude" } });
    expect(ran).toBe(0);
  });

  it("reports a missing npm as blocked (not as a failed install)", () => {
    const installer = new RuntimeInstaller(ready({ resolveNpm: () => undefined }));
    expect(installer.status("claude-acp")).toMatchObject({ state: "blocked", blockedBy: { missing: "npm" } });
    expect(installer.install("claude-acp")).toMatchObject({ state: "blocked" });
  });

  it("lets a blocked runtime become installable once the prerequisite shows up", () => {
    let claude: string | undefined;
    const installer = new RuntimeInstaller(ready({ resolveCommand: () => claude, run: async (_name, spec, directory) => {
      const binary = path.join(directory, "node_modules", ".bin", spec.bin);
      mkdirSync(path.dirname(binary), { recursive: true });
      writeFileSync(binary, "#!/bin/sh\n");
    } }));
    expect(installer.status("claude-acp")?.state).toBe("blocked");
    claude = "/usr/bin/claude";
    expect(installer.status("claude-acp")?.state).toBe("available");
  });

  it("installs in the background, verifies the executable on disk, and never starts two installs", async () => {
    const runtimeRoot = tempRoot();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runs: string[] = [];
    let changes = 0;
    const installer = new RuntimeInstaller(ready({
      runtimeRoot,
      onChange: () => { changes += 1; },
      run: async (_name, spec, directory) => {
        runs.push(directory);
        await gate;
        const binary = path.join(directory, "node_modules", ".bin", spec.bin);
        mkdirSync(path.dirname(binary), { recursive: true });
        writeFileSync(binary, "#!/bin/sh\n");
      },
    }));

    expect(installer.install("claude-acp")?.state).toBe("installing");
    // 连点不能起第二个 npm。
    expect(installer.install("claude-acp")?.state).toBe("installing");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toBe(path.join(runtimeRoot, "deps", "claude-agent-acp"));

    release();
    await until(() => installer.status("claude-acp")?.state === "available");
    expect(changes).toBe(1);
    expect(findInstalledCommand(runtimeRoot, "claude-acp", getInstallSpec("claude-acp")!)).toBeDefined();
  });

  it("reports why an install failed and allows a retry", async () => {    let fail = true;
    const installer = new RuntimeInstaller(ready({
      run: async (_name, spec, directory) => {
        if (fail) throw new Error("npm install 失败（退出码 1）：boom");
        const binary = path.join(directory, "node_modules", ".bin", spec.bin);
        mkdirSync(path.dirname(binary), { recursive: true });
        writeFileSync(binary, "#!/bin/sh\n");
      },
    }));

    installer.install("claude-acp");
    await until(() => installer.status("claude-acp")?.state === "failed");
    expect(installer.status("claude-acp")).toMatchObject({ state: "failed", error: expect.stringContaining("boom") });

    fail = false;
    installer.install("claude-acp");
    await until(() => installer.status("claude-acp")?.state === "available");
  });

  // 用户的两步：① 扫到 claude 就显示出来 ② 点接入，失败就交给元智能体。
  // 这条钉住①的后半句：状态里要把**平台认到的那个文件**带出来（设置页直接摆这一行）。
  it("reports the located prerequisite so the settings page can show which file was found", () => {
    expect(new RuntimeInstaller(ready()).status("claude-acp")).toMatchObject({ prerequisite: { command: "claude", path: "/usr/bin/claude" } });
    expect(new RuntimeInstaller(ready({ resolveCommand: () => undefined })).status("claude-acp")).toMatchObject({ state: "blocked", prerequisite: { command: "claude", path: undefined } });
  });

  // 这条钉住②的后半句：失败不能被丢在界面上等用户自己去点「诊断修复」。
  it("notifies a failure listener exactly once so the repair can be handed off automatically", async () => {
    const seen: Array<{ name: string; error: string }> = [];
    const installer = new RuntimeInstaller(ready({ run: async () => { throw new Error("npm install 失败（退出码 1）：boom"); } }));
    installer.onFailure((name, error) => { seen.push({ name, error }); });
    installer.install("claude-acp");
    await until(() => installer.status("claude-acp")?.state === "failed");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: "claude-acp", error: expect.stringContaining("boom") });
  });

  it("treats an install that produced no executable as a failure", async () => {
    const installer = new RuntimeInstaller(ready({ run: async () => undefined }));
    installer.install("claude-acp");
    await until(() => installer.status("claude-acp")?.state === "failed");
    expect(installer.status("claude-acp")).toMatchObject({ error: expect.stringContaining("找不到可执行文件") });
  });

  // Windows 精简包可以带 `--with-claude-acp`：驱动随安装包到达，不需要用户点「接入」。
  // 解析顺序必须是「用户后来装到数据目录的那份」优先，预装只是兜底。
  it("finds a runtime dependency preinstalled with the app, after the data-root copy", () => {
    const runtimeRoot = tempRoot();
    const bundled = tempRoot();
    const binName = process.platform === "win32" ? "claude-agent-acp.cmd" : "claude-agent-acp";
    const bundledBin = path.join(bundled, "claude-agent-acp", "node_modules", ".bin", binName);
    mkdirSync(path.dirname(bundledBin), { recursive: true });
    writeFileSync(bundledBin, "#!/bin/sh\n");
    const previous = process.env.PROTO_AGENT_BUNDLED_DEPS;
    process.env.PROTO_AGENT_BUNDLED_DEPS = bundled;
    try {
      expect(findInstalledCommand(runtimeRoot, "claude-acp", getInstallSpec("claude-acp")!)).toBe(bundledBin);
      const installedBin = path.join(runtimeRoot, "deps", "claude-agent-acp", "node_modules", ".bin", binName);
      mkdirSync(path.dirname(installedBin), { recursive: true });
      writeFileSync(installedBin, "#!/bin/sh\n");
      expect(findInstalledCommand(runtimeRoot, "claude-acp", getInstallSpec("claude-acp")!)).toBe(installedBin);
    } finally {
      if (previous === undefined) delete process.env.PROTO_AGENT_BUNDLED_DEPS;
      else process.env.PROTO_AGENT_BUNDLED_DEPS = previous;
    }
  });
});

function fakeAdapter(name: string): RuntimeAdapter {
  return {
    name,
    capabilities: () => ({ sessionResume: false, cancel: false }),
    healthCheck: async () => false,
    contractStatus: async () => undefined,
    listModels: async () => [],
    createSession: (() => { throw new Error("install must not create sessions"); }) as never,
    resumeSession: (() => { throw new Error("install must not create sessions"); }) as never,
    send: (() => { throw new Error("install must not send"); }) as never,
    subscribe: (() => { throw new Error("install must not subscribe"); }) as never,
    abort: (() => { throw new Error("install must not abort"); }) as never,
    disposeSession: (() => { throw new Error("install must not dispose"); }) as never,
  };
}

function harness(installer: RuntimeInstaller) {
  const runtimes = new RuntimeRegistry();
  for (const name of ["claude-acp", "claude", "pi-sdk"]) runtimes.register(fakeAdapter(name));
  // 「失败自动转交」要在路由层接线（`installer.onFailure` → 开元智能体会话），所以这两组依赖要能观测。
  const created: Array<Record<string, unknown>> = [];
  const sent: string[] = [];
  const deps = {
    runtimes,
    runtimeProfile: { provider: "pi-sdk", providers: ["claude-acp", "claude", "pi-sdk"] },
    platformInfo: { runtimeRoot: "/data/runtime" },
    modelConnections: { listForRuntime: async () => [] },
    agents: { load: async (name: string) => ({ name, root: "/workspace/agents/meta-agent", revision: "rev-1" }) },
    sessions: {
      create: async (options: Record<string, unknown>) => { created.push(options); return { id: `s${created.length}` }; },
      startSend: async (id: string, prompt: string) => { sent.push(prompt); return { id }; },
    },
  } as unknown as ApiDependencies;
  const routes = createRuntimeRoutes(deps, undefined, installer);
  const installRoute = routes.find((route) => route.method === "POST" && route.path === "/api/runtime/:name/install")!;
  return { installRoute, created, sent };
}

const call = (route: Route, name: string) => route.handler({ request: undefined as unknown as IncomingMessage, url: new URL(`http://local/api/runtime/${name}/install`), params: { name } });

describe("POST /api/runtime/:name/install", () => {
  it("refuses unknown runtimes and runtimes the platform does not install", async () => {
    const installer = new RuntimeInstaller(ready({ run: async () => undefined }));
    const { installRoute } = harness(installer);
    await expect(call(installRoute, "nope")).rejects.toThrow(/未知的运行时/);
    await expect(call(installRoute, "claude")).rejects.toThrow(/不支持由平台安装/);
  });

  it("starts the install and reports installing", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const installer = new RuntimeInstaller(ready({ run: async () => { await gate; } }));
    const { installRoute } = harness(installer);
    const result = (await call(installRoute, "claude-acp")) as { state?: string };
    expect(result.state).toBe("installing");
    release();
    await until(() => installer.status("claude-acp")?.state === "failed"); // 没产出可执行文件 → failed
  });

  // 用户的两步里的第二步：点「接入」→ 最终失败 → 直接交给元智能体，不用他再自己找按钮。
  it("hands a failed install to the meta agent by itself", async () => {
    const installer = new RuntimeInstaller(ready({ run: async () => { throw new Error("npm install 失败（退出码 1）：boom"); } }));
    const { installRoute, created, sent } = harness(installer);
    await call(installRoute, "claude-acp");
    await until(() => created.length === 1);
    expect(created[0]).toMatchObject({ agent: "meta-agent", runtime: "pi-sdk", permissions: { preset: "danger-full-access" } });
    // 提示词要把“接入也失败了”和错误原文带上，并把验收动作换成“再点一次接入并等 healthy”。
    expect(sent[0]).toContain("boom");
    expect(sent[0]).toContain("/api/runtime/claude-acp/install");
  });
});

/**
 * 装驱动之前的那次预检：`blocker()` 只判"文件存在"，Windows 上 `.cmd` 垫片因此一律放行。
 * 0.1.47 之前的真实成本是「等 70MB 下载 → 会话仍然 Internal error」，这里把两个分支钉住。
 */
describe("preflightClaudeCommand", () => {
  it("passes a native exe straight to --version (the .cmd shim case from win11)", async () => {
    // 路径用 POSIX 形状：`path.isAbsolute` 在 Linux 上不认 `C:\\`，而这些用例要在 Linux 上跑
    // （Windows 垫片的读法由 platforms/ 自己的用例守）。
    const shim = path.join("/users/ylb/Programs/ProtoAgent", "claude.cmd");
    const exe = path.join("/users/ylb/Programs/ProtoAgent/node_modules/@anthropic-ai/claude-code/bin", "claude.exe");
    const seen: string[] = [];
    await expect(preflightClaudeCommand(shim, () => ({ command: exe, prefixArgs: [] }), async (target) => {
      seen.push(target.command);
      return { ok: true, detail: "2.1.304 (Claude Code)" };
    })).resolves.toBeUndefined();
    expect(seen).toEqual([exe]);
  });

  it("refuses an unresolvable .cmd shim before downloading anything", async () => {
    const shim = path.join("/program files/nodejs", "claude.cmd");
    // 读不出垫片时 platform 退回"原路径 + 空 prefixArgs"（见 windows/os.ts）→ 解不开。
    await expect(preflightClaudeCommand(shim, (command) => ({ command, prefixArgs: [] }), async () => ({ ok: true, detail: "不该被调到" })))
      .rejects.toThrow(/解不出驱动能启动的形态/);
  });

  it("refuses a claude that exists but cannot start", async () => {
    const parse = (candidate: string): CliInvocation => ({ command: candidate, prefixArgs: [] });
    await expect(preflightClaudeCommand("/usr/local/bin/claude-native", parse, async () => ({ ok: false, detail: "退出码 1，stderr：CANNOT_EXEC" })))
      .rejects.toThrow(/起不来：退出码 1.*CANNOT_EXEC/);
  });

  it("runs a script entry through node, like the SDK does", async () => {
    const parse = (): CliInvocation => ({ command: "/usr/bin/node", prefixArgs: ["/opt/claude/bin/cli.js"] });
    let observed: CliInvocation | undefined;
    await preflightClaudeCommand("/usr/local/bin/claude", parse, async (target) => {
      observed = target;
      return { ok: true, detail: "2.1.304" };
    });
    expect(observed).toEqual({ command: "node", prefixArgs: ["/opt/claude/bin/cli.js"] });
  });
});
