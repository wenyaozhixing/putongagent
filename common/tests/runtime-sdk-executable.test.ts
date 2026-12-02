import { describe, expect, it } from "vitest";
import path from "node:path";
import type { CliInvocation } from "../../platforms/index.js";
import { pathEnvPatch, prependPath, resolveSdkExecutable } from "../../common/engine/runtime/sdk-executable.js";

/**
 * `CLAUDE_CODE_EXECUTABLE` 的形态问题（Windows npm 垫片）。
 *
 * 背景：`claude-acp` 不装 Anthropic 那份 255MB 的 CLI，而是把用户已装的 `claude` 交给
 * `claude-agent-sdk`。SDK 只拿一个路径、自己决定怎么起：脚本后缀 → `node <path>`，其余 → 直接
 * `spawn(path)`（`shell:false`）。npm 在 Windows 上只留 `claude.cmd`，原样交出去就是
 * `spawn EINVAL`，再被 SDK 说成「native binary failed to launch」。这些用例把"垫片 → 真入口 +
 * node 目录"这条转换钉住；`invocation` 注入使它在 Linux 上也能测。
 */
const node = "/opt/proto-agent/node.exe";

/** 与 `platform.cliInvocation` 对 Windows 垫片的返回值同形（读垫片那步由 platform 自己的用例守）。 */
function shimInvocation(entry: string): (command: string) => CliInvocation {
  return () => ({ command: node, prefixArgs: [entry] });
}

describe("resolveSdkExecutable", () => {
  it("把 npm 垫片换成真 JS 入口，并带上 node 目录", () => {
    const claude = path.join("/users/x", "AppData", "Roaming", "npm", "claude.cmd");
    const entry = path.join("/users/x", "AppData", "Roaming", "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    expect(resolveSdkExecutable(claude, shimInvocation(entry))).toEqual({
      executable: entry,
      pathPrefix: path.dirname(node),
    });
  });

  it("原生 .exe 原样交出去（SDK 自己当二进制 spawn）", () => {
    const exe = "C:\\Users\\x\\AppData\\Local\\claude\\bin\\claude.exe";
    expect(resolveSdkExecutable(exe, (command) => ({ command, prefixArgs: [] }))).toEqual({ executable: exe });
  });

  it("垫片转发给原生 exe 时用那个 exe（`bin/claude.exe` 类包的唯一形态）", () => {
    // `@anthropic-ai/claude-code` 2.x 的 `bin` 是 `bin/claude.exe`，npm 垫片没有 `%_prog%` 那一行，
    // 平台层已经把垫片解成 `{ command: exe, prefixArgs: [] }`。
    const claude = path.join("/users/x", "AppData", "Roaming", "npm", "claude.cmd");
    const exe = path.join("/users/x", "AppData", "Roaming", "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    expect(resolveSdkExecutable(claude, (command) => (path.extname(command) === ".cmd" ? { command: exe, prefixArgs: [] } : { command, prefixArgs: [] }))).toEqual({ executable: exe });
  });

  it("解不开的垫片宁可不设：交给 SDK 只会是 EINVAL + 误导文案", () => {
    const claude = path.join("/users/x", "AppData", "Roaming", "npm", "claude.cmd");
    // platform 读不出垫片时返回原路径 + 空 prefixArgs（见 windows/os.ts 的 resolveCliInvocation）
    expect(resolveSdkExecutable(claude, (command) => ({ command, prefixArgs: [] }))).toEqual({});
    expect(resolveSdkExecutable(claude, () => { throw new Error("垫片读不出来"); })).toEqual({});
  });

  it("没有 claude 就不设，让 SDK 报「缺可选依赖」（指向真正的修法）", () => {
    expect(resolveSdkExecutable(undefined, shimInvocation("/whatever/cli.js"))).toEqual({});
  });

  it("垫片指向的不是脚本后缀时也不设（SDK 会把它当二进制）", () => {
    const claude = path.join("/users/x", "npm", "claude.cmd");
    expect(resolveSdkExecutable(claude, shimInvocation(path.join("/users/x", "npm", "claude.exe")))).toEqual({});
  });

  it("相对入口不算数（SDK 的 spawn 不解析相对路径的语义与我们不同）", () => {
    const claude = path.join("/users/x", "npm", "claude.cmd");
    expect(resolveSdkExecutable(claude, shimInvocation("cli.js"))).toEqual({});
  });
});

describe("PATH 前插", () => {
  it("已在 PATH 里就不重复加", () => {
    const existing = [path.dirname(node), "/usr/bin"].join(path.delimiter);
    expect(prependPath(path.dirname(node), existing)).toBe(existing);
  });

  it("空 PATH 也能得到可用值", () => {
    expect(prependPath("/opt/n", undefined)).toBe("/opt/n");
  });

  it("补丁跟着宿主已有的大小写走（Windows 上通常是 Path）", () => {
    // 另起一个 "PATH" 会在环境块里留下两个只差大小写的同名变量。
    const env = { Path: ["C:\\Windows", "C:\\tools"].join(path.delimiter), HOME: "/home/x" };
    expect(pathEnvPatch("C:\\proto\\node", env)).toEqual({
      Path: ["C:\\proto\\node", "C:\\Windows", "C:\\tools"].join(path.delimiter),
    });
    expect(pathEnvPatch("/opt/n", { PATH: "/usr/bin" })).toEqual({ PATH: ["/opt/n", "/usr/bin"].join(path.delimiter) });
    expect(pathEnvPatch("/opt/n", {})).toEqual({ PATH: "/opt/n" });
  });
});
