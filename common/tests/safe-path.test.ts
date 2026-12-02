import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { homedir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertUnderRoot, isUnderRoot, unsafeRootReason, unsafeRootWarning } from "../engine/safe-path.js";
import { isRuntimeStateEntry } from "../engine/agent/transfer.js";
import { looksLikeAgentWorkspace } from "../engine/agent/repository.js";
import { dataRootNotice, resolveDataLayout } from "../server/data-home.js";

/**
 * 路径护栏（2026-11-10 路径审计的落地）：判据是「删它下面的东西，会不会等于删用户自己的目录」。
 * 这里既验判断逻辑，也真跑一次删除——护栏写错会让正常清理开始失败，那同样要能被测出来。
 */
describe("safe-path：根与目标", () => {
  let tmp: string;
  beforeEach(async () => { tmp = await mkdtemp(path.join(os.tmpdir(), "safe-path-")); });
  afterEach(async () => { await rm(tmp, { recursive: true, force: true }).catch(() => undefined); });

  it("正常子目录通过，根本身/父目录/外部路径被拒", () => {
    const root = path.join(tmp, "agents");
    expect(isUnderRoot(path.join(root, "自开发agent"), root)).toBe(true);
    expect(isUnderRoot(path.join(root, "a", "b"), root)).toBe(true);
    expect(isUnderRoot(root, root)).toBe(false); // 根本身不是「子目录」
    expect(isUnderRoot(tmp, root)).toBe(false); // 父目录
    expect(isUnderRoot("/etc/passwd", root)).toBe(false); // 根外绝对路径
    expect(isUnderRoot(path.join(root, "..", "x"), root)).toBe(false); // 拼出 .. 之后
  });

  it("删/覆盖前置断言：根外一律抛 InvalidInputError（带可读原因）", () => {
    const root = path.join(tmp, "agents");
    expect(() => assertUnderRoot(path.join(root, "x"), root)).not.toThrow();
    expect(() => assertUnderRoot(root, root)).toThrow(/不在允许的根之下/);
    expect(() => assertUnderRoot(path.join(root, "..", "x"), root)).toThrow(/不在允许的根之下/);
  });

  it("危险的根：/、家目录、家目录的上级只提示，不拒绝（老用户兼容）", () => {
    expect(unsafeRootReason("/")).toMatch(/文件系统根/);
    expect(unsafeRootReason(homedir())).toMatch(/家目录/);
    expect(unsafeRootReason(path.dirname(homedir()))).toMatch(/上级/);
    expect(unsafeRootReason(tmp)).toBeNull(); // 临时目录是可用的根
    expect(unsafeRootWarning(homedir())).toMatch(/平台照常运行/);
    expect(unsafeRootWarning(tmp)).toBeNull();
  });

  it("护栏不会误伤正常删除：真在临时根里建目录再删掉", async () => {
    const root = path.join(tmp, "agents");
    const victim = path.join(root, "someone");
    await mkdir(victim, { recursive: true });
    await writeFile(path.join(victim, "agent.md"), "x", "utf8");
    expect(() => assertUnderRoot(victim, root)).not.toThrow();
    await rm(victim, { recursive: true, force: true });
    expect(existsSync(victim)).toBe(false);
  });
});

describe("危险的数据根：照常启动，靠删除前的身份校验兜住", () => {
  let tmp: string;
  beforeEach(async () => { tmp = await mkdtemp(path.join(os.tmpdir(), "safe-root-")); });
  afterEach(async () => { await rm(tmp, { recursive: true, force: true }).catch(() => undefined); });

  it("PROTO_AGENT_HOME=家目录 / AGENTS_ROOT=/ 不再拒绝启动（升级后老用户起不来比风险更糟）", () => {
    const unsafe = resolveDataLayout({ AGENTS_ROOT: "/" } as NodeJS.ProcessEnv, "/repo");
    expect(unsafe.agentsRoot).toBe("/");
    expect(dataRootNotice(unsafe).join("\n")).toMatch(/平台照常运行/);
    // 正常配置照旧能用（临时目录当数据根是测试与开发态的主路）。
    const layout = resolveDataLayout({ PROTO_AGENT_HOME: "/tmp/proto-agent-test" } as NodeJS.ProcessEnv, "/repo");
    expect(layout.agentsRoot).toBe("/tmp/proto-agent-test/agents");
    expect(layout.dataRoot).toBe("/tmp/proto-agent-test");
  });

  it("身份校验：没有 .agent/manifest.yaml 也没有 agent.md 的目录不算 Agent 工作区", async () => {
    const plain = path.join(tmp, "Documents");
    await mkdir(plain, { recursive: true });
    expect(await looksLikeAgentWorkspace(plain)).toBe(false); // 家目录里同名的普通目录：删不动
    const real = path.join(tmp, "真 Agent");
    await mkdir(path.join(real, ".agent"), { recursive: true });
    await writeFile(path.join(real, ".agent", "manifest.yaml"), "name: x\n", "utf8");
    expect(await looksLikeAgentWorkspace(real)).toBe(true); // 真 Agent 照旧能删
  });
});

describe("导入包的运行态白名单", () => {
  it("只认 sessions/attachments/memory，其余（含 .git）一律丢弃", () => {
    for (const name of ["sessions", "attachments", "memory"]) expect(isRuntimeStateEntry(name)).toBe(true);
    // 2026-11-10 P0：`.git/hooks/pre-commit` 曾被整棵拷进刚克隆的仓库，导入时 git commit 就执行它。
    for (const name of [".git", "hooks", "repo.bundle", ".agent", "runtime", ".."]) expect(isRuntimeStateEntry(name)).toBe(false);
  });
});
