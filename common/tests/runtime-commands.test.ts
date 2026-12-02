import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { describeCommandStart, findExecutableOnPath, locateRuntimeCommand, resolveRuntimeCommand, RuntimeCommandStore } from "../engine/runtime/commands.js";
import { platformFor } from "../../platforms/index.js";
import { createPlatformRoutes } from "../server/routes/platform.js";
import type { ApiDependencies } from "../server/http.js";
import type { Route } from "../server/router.js";

describe("describeCommandStart（起不来的扥错里要写清现场）", () => {
  it("说出文件在不在、从哪来、实际 spawn 成什么形态", async () => {
    // 真实 issue：选 DSH 后报一句裸的 `spawn EFTYPE`，用户无法判读。现在要能看出“认到哪个文件 +
    // 这个值是谁给的 + 平台准备怎么起它”——三个事实决定了下一步是改设置、换入口、还是重装。
    const dir = await mkdtemp(path.join(os.tmpdir(), "describe-start-"));
    try {
      const script = path.join(dir, "dsh");
      await writeFile(script, "#!/usr/bin/env node\n");
      const described = describeCommandStart(script, { source: "settings", invocation: platformFor("win32").cliInvocation(script) });
      expect(described).toContain("文件存在");
      expect(described).toContain("设置 → 运行时");
      expect(described).toContain(`用 node 起 ${script}`);
      // 填错了路径也要照实说，不能只留一句 spawn 错。
      expect(describeCommandStart(path.join(dir, "nope.exe"), { exists: () => false })).toContain("文件不存在");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

let root: string;
beforeAll(async () => { root = await mkdtemp(path.join(os.tmpdir(), "runtime-commands-")); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

/** 够用的 `IncomingMessage`：`readJson` 只用它读 chunks 与 `content-type`。 */
function fakeRequest(body: unknown): IncomingMessage {
  const stream = Readable.from([JSON.stringify(body)]);
  Object.assign(stream, { headers: { "content-type": "application/json" } });
  return stream as unknown as IncomingMessage;
}

describe("RuntimeCommandStore", () => {
  it("round-trips absolute paths and drops empty entries, so clearing a field is how you unset it", async () => {
    const store = new RuntimeCommandStore(root);
    const saved = await store.save({ opencode: "/opt/bin/opencode", codex: "", pi: "   " });
    expect(saved).toEqual({ opencode: "/opt/bin/opencode" });
    expect(store.read()).toEqual({ opencode: "/opt/bin/opencode" });
    expect(JSON.parse(await readFile(path.join(root, "runtime-commands.json"), "utf8"))).toEqual({ opencode: "/opt/bin/opencode" });
  });

  it("treats a corrupt file as 'nothing was set' instead of failing the boot", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-commands-bad-"));
    try {
      await writeFile(path.join(dir, "runtime-commands.json"), "{ not json");
      expect(new RuntimeCommandStore(dir).read()).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveRuntimeCommand", () => {
  const ENV = "RUNTIME_TEST_COMMAND";
  afterEach(() => { delete process.env[ENV]; });

  it("prefers the setting, then the startup variable, then the caller's default", () => {
    process.env[ENV] = "/from/env";
    expect(resolveRuntimeCommand({ opencode: "/from/setting" }, "opencode", ENV, "opencode")).toBe("/from/setting");
    expect(resolveRuntimeCommand({}, "opencode", ENV, "opencode")).toBe("/from/env");
    delete process.env[ENV];
    expect(resolveRuntimeCommand({}, "opencode", ENV, "opencode")).toBe("opencode");
  });

  it("returns undefined rather than an empty string when nothing is configured", () => {
    // codex treats "no command" as its own default; an empty string would be spawned as a command.
    expect(resolveRuntimeCommand({}, "codex", ENV)).toBeUndefined();
  });
});

describe("findExecutableOnPath", () => {
  it("finds a command on PATH and resolves it past a symlink, so `node <bin>` gets the real file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-path-scan-"));
    try {
      const real = path.join(dir, "dsh-real.js");
      await writeFile(real, "#!/usr/bin/env node\n", { mode: 0o755 });
      const link = path.join(dir, "dsh");
      await symlink(real, link);
      // 符号链接必须被解开：Windows 上 npm 全局装出来的是 .cmd 壳，POSIX 上是一层链接，
      // 而 dsh 适配器拿到的必须是一个能交给 node 执行的 JS 入口。
      expect(findExecutableOnPath("dsh", { PATH: dir })).toBe(await realpath(real));
      expect(findExecutableOnPath("dsh", { PATH: dir })).not.toBe(link);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("skips a same-named directory and a non-executable file instead of handing spawn something unusable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-path-bad-"));
    try {
      // 同名的目录先摆上：PATH 上这种东西不少，而把它交给 spawn 只会得到一个更看不懂的错误。
      await mkdir(path.join(dir, "dsh"));
      expect(findExecutableOnPath("dsh", { PATH: dir })).toBeUndefined();
      await rm(path.join(dir, "dsh"), { recursive: true, force: true });
      await writeFile(path.join(dir, "dsh"), "not executable", { mode: 0o644 });
      expect(findExecutableOnPath("dsh", { PATH: dir })).toBeUndefined();
      expect(findExecutableOnPath("dsh", { PATH: "" })).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("GET/POST /api/runtime-commands", () => {
  const routes = () => createPlatformRoutes({ runtimes: { names: () => ["opencode", "pi-sdk"] }, runtimeCommands: new RuntimeCommandStore(root) } as unknown as ApiDependencies);
  const find = (method: Route["method"]): Route => routes().find((route) => route.method === method && route.path === "/api/runtime-commands")!;
  const post = (body: unknown) => find("POST").handler({ request: fakeRequest(body), url: new URL("http://local/api/runtime-commands"), params: {} });

  it("saves an enabled runtime's absolute path and reports it back", async () => {
    const result = await post({ commands: { opencode: "/opt/bin/opencode", "pi-sdk": "" } }) as { commands: Record<string, string>; restartRequired: boolean };
    expect(result.commands).toEqual({ opencode: "/opt/bin/opencode" });
    expect(result.restartRequired).toBe(true);
    expect(await find("GET").handler({ request: undefined as unknown as IncomingMessage, url: new URL("http://local/api/runtime-commands"), params: {} })).toMatchObject({ known: ["opencode", "pi-sdk"] });
  });

  it("rejects a runtime this process does not have, instead of storing a setting nobody reads", async () => {
    await expect(post({ commands: { "not-a-runtime": "/opt/bin/x" } })).rejects.toThrow(/未知运行时/);
  });

  it("rejects a relative path, because a relative path is exactly what breaks under desktop launch", async () => {
    await expect(post({ commands: { opencode: "opencode" } })).rejects.toThrow(/绝对路径/);
  });
});

describe("locateRuntimeCommand（这条命令到底解析到了哪、值从哪儿来）", () => {
  /**
   * `claude-acp` 起不来时，用户第一个要问的是"平台认的是哪个 claude"。只回一个路径猜不出来源，
   * 于是失败文案与诊断都写不清"你填的那条路径不存在"与"我从 PATH 上认到了这个垫片"的区别。
   */
  afterEach(() => { delete process.env.RUNTIME_TEST_COMMAND; });

  it("设置里的绝对路径优先，且带 source=settings", () => {
    expect(locateRuntimeCommand({ claude: "/opt/claude/bin/claude" }, "claude", "RUNTIME_TEST_COMMAND", "claude", () => true))
      .toEqual({ command: "/opt/claude/bin/claude", source: "settings" });
  });

  it("设置里的路径不存在时不回退到 PATH（填错了就该说填错了）", () => {
    expect(locateRuntimeCommand({ claude: "/opt/typo/claude" }, "claude", "RUNTIME_TEST_COMMAND", "claude", () => false)).toBeUndefined();
  });

  it("启动变量次之（source=env）", () => {
    process.env.RUNTIME_TEST_COMMAND = "/opt/env/claude";
    expect(locateRuntimeCommand({}, "claude", "RUNTIME_TEST_COMMAND", "claude", () => true))
      .toEqual({ command: "/opt/env/claude", source: "env" });
  });

  it("都没配时按名字在 PATH 上找（source=path）；找不到就是没有，不编一条", () => {
    const found = locateRuntimeCommand({}, "definitely-not-a-real-command-xyz", "RUNTIME_TEST_COMMAND");
    expect(found).toBeUndefined();
    const node = locateRuntimeCommand({}, "node-basename-from-process", "RUNTIME_TEST_COMMAND", path.basename(process.execPath));
    expect(node?.source).toBe("path");
    expect(node?.command).toBe(process.execPath);
  });

  // 0.1.47 在 win11 上真正卡住的那一步：`claude` 在 `%APPDATA%\npm` / `%LOCALAPPDATA%\Programs` 里，
  // 但那两个目录不在 PATH 上（桌面图标拉起的平台 PATH 只有系统那几项）→「用户明明装了，界面什么都没有」。
  it("PATH 之外再扫常见安装目录，且如实报 source=scan", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "runtime-install-dir-"));
    // 名字必须保证不在 PATH 上，否则测的就是 PATH 分支了。
    const name = "definitely-not-on-path-xyz";
    try {
      const bin = path.join(dir, name);
      await writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
      const located = locateRuntimeCommand({}, "probe", "RUNTIME_TEST_COMMAND", name, () => true, [dir]);
      expect(located).toEqual({ command: await realpath(bin), source: "scan" });
      // 目录里没有就是没有：扫描不改变「找不到就是找不到」。
      expect(locateRuntimeCommand({}, "probe", "RUNTIME_TEST_COMMAND", name, () => true, [path.join(dir, "nope")])).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("装了、但设置里填错了路径时仍然说“填错了”，不去扫描目录里找个同名的顶上", () => {
    const located = locateRuntimeCommand({ claude: "/opt/typo/claude" }, "claude", "RUNTIME_TEST_COMMAND", "claude", () => false, ["/usr/bin"]);
    expect(located).toBeUndefined();
  });
});
