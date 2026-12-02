import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentRepository, AgentWorkspace } from "../engine/agent/index.js";
import { migrateLegacyDisplayNames } from "../engine/agent/legacy-names.js";
import { AgentUiStore } from "../engine/agent/ui-store.js";
import { GitRepository } from "../engine/storage/git.js";

const tempRoots: string[] = [];
const gitEnv = {
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
};

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = "self-improve-agents-test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  process.env.GIT_COMMITTER_NAME = "self-improve-agents-test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";
});

afterAll(() => {
  for (const [key, value] of Object.entries(gitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("migrateLegacyDisplayNames", () => {
  it("把平台侧的旧显示名搬进 manifest，并删掉旧值（幂等）", async () => {
    const { repo, store, root, logs } = await setup();
    await writeLegacy(root, { helper: "小助手", icon_only: undefined });

    const first = await migrateLegacyDisplayNames(repo, store, (line) => logs.push(line));

    expect(first.migrated).toEqual(["helper"]);
    expect((await repo.load("helper")).displayName).toBe("小助手");
    expect((await repo.load("helper")).manifest.display_name).toBe("小助手");
    // 旧值必须删掉：留着它，界面与查重就有两个来源。
    expect((await store.read()).agents.helper?.displayName).toBeUndefined();

    const second = await migrateLegacyDisplayNames(repo, store, (line) => logs.push(line));
    expect(second).toEqual({ migrated: [], dropped: [] });
  });

  it("manifest 已有显示名时，旧值只是过期副本，直接删", async () => {
    const { repo, store, root, logs } = await setup();
    await repo.setDisplayName("helper", "资产里的名字");
    await writeLegacy(root, { helper: "平台上的旧名字" });

    await migrateLegacyDisplayNames(repo, store, (line) => logs.push(line));

    expect((await repo.load("helper")).displayName).toBe("资产里的名字");
    expect((await store.read()).agents.helper?.displayName).toBeUndefined();
  });

  it("旧值非法或被别人占着就丢弃并记日志，不让它顶掉查重", async () => {
    const { repo, store, root, logs } = await setup();
    await repo.setDisplayName("other", "抢占者");
    await writeLegacy(root, { helper: "抢占者", broken: "坏\n名字", ghost: "已经不存在的 Agent" });

    const result = await migrateLegacyDisplayNames(repo, store, (line) => logs.push(line));

    expect(result.dropped.sort()).toEqual(["broken", "ghost", "helper"]);
    // 引擎层不回退身份名（`null` = 没设），界面回退是显示层的事：旧值没搬进来，就不该假装有。
    expect((await repo.load("helper")).displayName).toBeNull();
    expect(logs.some((line) => line.includes("抢占者"))).toBe(true);
    // 残留条目（Agent 已删）也要清掉：否则同名重建会继承旧名字。
    const data = await store.read();
    expect(data.agents.helper?.displayName).toBeUndefined();
    expect(data.agents.ghost?.displayName).toBeUndefined();
    expect(data.agents.broken?.displayName).toBeUndefined();
  });
});

async function setup() {
  // 正式布局：数据根下是 `agents/`，共享池与它同级（池的位置从工作区往上两级推导）。
  const base = await mkdtemp(path.join(os.tmpdir(), "self-improve-agents-legacy-"));
  tempRoots.push(base);
  const root = path.join(base, "agents");
  await mkdir(root, { recursive: true });
  const repo = new AgentRepository(root, path.join(root, "meta-agent"));
  const parent = new GitRepository(root);
  await parent.init();
  await writeFile(path.join(root, "agent.md"), "platform\n", "utf8");
  await parent.addAll();
  await parent.commit("seed platform root");
  const meta = new AgentWorkspace(path.join(root, "meta-agent"));
  await meta.ensure();
  await meta.writeManifest({ name: "meta-agent", description: "Shared foundation" });
  await writeFile(path.join(meta.root, "agent.md"), "# meta-agent\n\nShared foundation agent\n", "utf8");
  // fork 的出闸条件：子 Agent 必须继承到自进化入口。
  await mkdir(path.join(meta.root, "skills", "self-improve"), { recursive: true });
  await writeFile(path.join(meta.root, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
  await new GitRepository(meta.root).init();
  await new GitRepository(meta.root).addAll();
  await new GitRepository(meta.root).commit("seed meta-agent");

  // 新建 Agent 走引用：池里给它一份自进化入口。
  const pool = path.join(base, "shared-pool");
  await mkdir(path.join(pool, "skills", "self-improve"), { recursive: true });
  await writeFile(path.join(pool, "shared-pool.yaml"), "version: 1\n", "utf8");
  await writeFile(path.join(pool, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");

  await repo.create({ name: "helper", description: "" });
  await repo.create({ name: "other", description: "" });
  // 升级前的 Agent 没有这个字段（显示名只在平台侧）：把新建时写进去的那行抹掉，还原成老形态。
  for (const name of ["helper", "other"]) await stripDisplayName(repo, name);
  const logs: string[] = [];
  return { repo, store: new AgentUiStore(path.join(base, "runtime")), root: path.join(base, "runtime"), logs };
}

/** 把 manifest 里的 `display_name` 摘掉（= 升级前建的 Agent）。 */
async function stripDisplayName(repo: AgentRepository, name: string): Promise<void> {
  const agent = await repo.load(name);
  const file = path.join(agent.root, ".agent", "manifest.yaml");
  const raw = await readFile(file, "utf8");
  await writeFile(file, raw.split("\n").filter((line) => !line.startsWith("display_name:")).join("\n"), "utf8");
  await new GitRepository(agent.root).commitPaths("legacy: 无显示名", [path.join(".agent", "manifest.yaml")]);
}

/** 模拟升级前的平台侧文件：显示名只躺在 `runtime/agent-ui.json` 里。 */
async function writeLegacy(root: string, entries: Record<string, string | undefined>): Promise<void> {
  await mkdir(root, { recursive: true });
  const agents: Record<string, { displayName?: string; icon?: string }> = {};
  for (const [name, displayName] of Object.entries(entries)) agents[name] = displayName ? { displayName } : { icon: "code" };
  await writeFile(path.join(root, "agent-ui.json"), JSON.stringify({ groups: [], membership: {}, agents }));
}
