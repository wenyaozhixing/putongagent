import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentRepository } from "../engine/agent/repository.js";
import { resolveSkillDir } from "../engine/agent/reference.js";
import { estimateExport, exportAgent, importAgentPack } from "../engine/agent/transfer.js";
import { AgentWorkspace } from "../engine/agent/workspace.js";
import { ConflictError } from "../engine/errors.js";
import { GitRepository } from "../engine/storage/git.js";

const execFileAsync = promisify(execFile);
/** 裸 git，用来复刻「产物已经被 commit 进历史」的存量 Agent（`git add -f` 才能绕过 .gitignore）。 */
async function gitRun(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-c", "user.name=p", "-c", "user.email=p@x", ...args], { cwd });
  return stdout;
}

let tmp: string;
let agentsRoot: string;
let sourceRoot: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "agent-transfer-"));
  agentsRoot = path.join(tmp, "agents");
  sourceRoot = path.join(tmp, "source", "demo");
  await makeAgent(sourceRoot, "demo", { model: "connection:00000000-0000-0000-0000-000000000000:deepseek%2Fv1", selfImprove: true });
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

/** A minimal but valid Agent workspace: manifest, agent.md, self-improve skill, optional runtime, one commit. */
async function makeAgent(root: string, name: string, options: { model?: string; selfImprove?: boolean; displayName?: string } = {}): Promise<string> {
  const workspace = new AgentWorkspace(root);
  await workspace.ensure();
  await workspace.writeManifest({ name, description: `${name} 的说明`, ...(options.displayName ? { display_name: options.displayName } : {}) });
  await writeFile(path.join(root, "agent.md"), `# ${name}\n\n## Identity\n\n我是 ${name}。\n`, "utf8");
  if (options.selfImprove !== false) {
    await mkdir(path.join(root, "skills", "self-improve"), { recursive: true });
    await writeFile(path.join(root, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
  }
  if (options.model) await workspace.writeRuntimeConfig({ provider: "pi-sdk", model: options.model });
  const git = new GitRepository(root);
  await git.init();
  await git.addAll();
  await git.commit("initial");
  return root;
}

async function exportTo(file: string): Promise<void> {
  await exportAgent(sourceRoot, file, {});
}

describe("Agent export", () => {
  it("round-trips into a clean workspace with full history when asked for it", async () => {
    // `withHistory: true` 是逃生口（整机迁移）：默认不再带历史，见下面的「资产快照」用例。
    const pack = path.join(tmp, "demo.zip");
    await exportAgent(sourceRoot, pack, { withHistory: true });

    const result = await importAgentPack(agentsRoot, pack, { knownConnectionIds: ["00000000-0000-0000-0000-000000000000"] });
    expect(result.name).toBe("demo");
    expect(result.renamed).toBe(false);

    const imported = path.join(agentsRoot, "demo");
    const status = await new GitRepository(imported).status();
    expect(status.clean).toBe(true);
    // A clean clone of HEAD keeps the exact revision — proof the history travelled, not just the files.
    expect(await new GitRepository(imported).currentRevision()).toBe(await new GitRepository(sourceRoot).currentRevision());
    expect(await readFile(path.join(imported, "agent.md"), "utf8")).toContain("我是 demo。");
  });

  it("导出默认不带共享池（系统）资产：平台能力装完由本机池提供，池也没有才拒绝", async () => {
    // adopt 之后的样子：本地 skills/ 全删，manifest 里没有 asset_ref（引用缺省生效，见 effectiveReference）。
    const poolRoot = path.join(tmp, "shared-pool"); // 数据根下的池（`sharedPoolRoot` 往上两级）
    await mkdir(path.join(poolRoot, "skills", "self-improve"), { recursive: true });
    await writeFile(path.join(poolRoot, "shared-pool.yaml"), "version: 1\n", "utf8");
    await writeFile(path.join(poolRoot, "skills", "self-improve", "SKILL.md"), "# 池里的自进化\n", "utf8");
    await rm(path.join(sourceRoot, "skills"), { recursive: true, force: true });
    await gitRun(sourceRoot, ["add", "-A"]);
    await gitRun(sourceRoot, ["commit", "-qm", "adopt"]);

    // 默认：包里只有它自己的资产（2026-11-05 用户要求）。自进化是**池**的能力，不是每个 Agent 的资产，
    // 所以包里没有它也该装得上：装载机有池，解析得到就算过（与 fork 同一条判据）。
    const bare = path.join(tmp, "pool-only.zip");
    const bareResult = await exportAgent(sourceRoot, bare, {});
    expect(bareResult.warnings.join("")).toMatch(/共享池/);
    const importedName = (await importAgentPack(agentsRoot, bare, { knownConnectionIds: [] })).name;
    const imported = path.join(agentsRoot, importedName);
    await expect(readFile(path.join(imported, "skills", "self-improve", "SKILL.md"), "utf8")).rejects.toThrow();
    const importedManifest = await new AgentWorkspace(imported).readManifest();
    expect(await resolveSkillDir(imported, importedManifest, "self-improve")).toBe(path.join(poolRoot, "skills", "self-improve"));

    // 勾上共享资源（整机迁移用）：池里那份 `self-improve` 实打实装进包，到了没有共享池的机器也能跑。
    const pack = path.join(tmp, "pool-only-system.zip");
    const result = await exportAgent(sourceRoot, pack, { includeSystemAssets: true });
    expect(result.warnings.join("")).toMatch(/共享池里本地没有的 1 个文件/);
    const standaloneRoot = path.join(tmp, "standalone");
    await mkdir(standaloneRoot, { recursive: true });
    await importAgentPack(standaloneRoot, pack, { knownConnectionIds: [] });
    expect(await readFile(path.join(standaloneRoot, importedName, "skills", "self-improve", "SKILL.md"), "utf8")).toContain("池里的自进化");

    // 本机连池都没有 → 真的没有任何自进化入口 → 拒绝，且话说清楚该修什么。
    await rm(poolRoot, { recursive: true, force: true });
    const lonely = path.join(tmp, "lonely");
    await mkdir(lonely, { recursive: true });
    await expect(importAgentPack(lonely, bare, { knownConnectionIds: [] })).rejects.toThrow(/self-improve/);
  });

  it("exports a dirty workspace as a snapshot instead of refusing", async () => {
    // 三种脏法都要走：改已跟踪文件、加未跟踪文件、删已跟踪文件。
    await writeFile(path.join(sourceRoot, "agent.md"), "# demo\n\n改过但没提交\n", "utf8");
    // 顶层未跟踪文件里只有 `*.md` 与两个 git 配置算资产（`selectAssets` 的白名单），所以脏法用 .md。
    await writeFile(path.join(sourceRoot, "uncommitted.md"), "draft", "utf8");
    await rm(path.join(sourceRoot, "skills", "self-improve", "SKILL.md"));
    const pack = path.join(tmp, "demo.zip");

    const result = await exportAgent(sourceRoot, pack, { includeState: false });
    expect(result.warnings.join("")).toMatch(/未提交改动/);
    expect(await stat(pack)).toBeTruthy();
    // 导出是只读的：本地工作区、索引、历史一点没动。
    expect((await new GitRepository(sourceRoot).status()).clean).toBe(false);
    expect(await new GitRepository(sourceRoot).currentRevision()).toBe(result.revision);

    // 但包里的快照必须等于用户看到的目录（这里把 self-improve 先补回去，否则导入会按设计拒绝）。
    await writeFile(path.join(sourceRoot, "skills", "self-improve", "SKILL.md"), "# self-improve\n", "utf8");
    const again = path.join(tmp, "demo-2.zip");
    await exportAgent(sourceRoot, again, { includeState: false });
    await importAgentPack(agentsRoot, again, { knownConnectionIds: [] });

    const imported = path.join(agentsRoot, "demo");
    expect(await readFile(path.join(imported, "uncommitted.md"), "utf8")).toBe("draft");
    expect(await readFile(path.join(imported, "agent.md"), "utf8")).toContain("改过但没提交");
    // 快照提交过，所以导入出来的工作区干净、可 fork。
    expect((await new GitRepository(imported).status()).clean).toBe(true);
  });

  it("carries sessions and memory that git deliberately ignores", async () => {
    await mkdir(path.join(sourceRoot, "sessions"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), '{"hello":"world"}', "utf8");
    await mkdir(path.join(sourceRoot, "memory"), { recursive: true });
    await writeFile(path.join(sourceRoot, "memory", "MEMORY.md"), "- 用户喜欢简洁\n", "utf8");

    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const imported = path.join(agentsRoot, "demo");
    expect(await readFile(path.join(imported, "sessions", "s1.json"), "utf8")).toContain("world");
    expect(await readFile(path.join(imported, "memory", "MEMORY.md"), "utf8")).toContain("简洁");
    // The ignored state must not make the imported workspace dirty — otherwise it could not be forked.
    expect((await new GitRepository(imported).status()).clean).toBe(true);
  });

  it("packs assets only when includeState is false", async () => {
    await mkdir(path.join(sourceRoot, "sessions"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), '{"hello":"world"}', "utf8");

    const pack = path.join(tmp, "demo.zip");
    const exported = await exportAgent(sourceRoot, pack, { includeState: false });
    expect(exported.warnings.join("")).toMatch(/只导出资产/);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const entries = await readdir(path.join(agentsRoot, "demo"));
    expect(entries).not.toContain("sessions");
    expect(await readFile(path.join(agentsRoot, "demo", "agent.md"), "utf8")).toContain("我是 demo。");
    expect((await new GitRepository(path.join(agentsRoot, "demo")).status()).clean).toBe(true);
  });

  it("估算各勾选项的体积，好让用户在勾附件之前先看见它多大", async () => {
    await mkdir(path.join(sourceRoot, "sessions", "attachments", "s1"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), "0123456789", "utf8");
    await writeFile(path.join(sourceRoot, "sessions", "attachments", "s1", "clip.mp4"), randomBytes(5000));
    await mkdir(path.join(sourceRoot, "memory"), { recursive: true });
    await writeFile(path.join(sourceRoot, "memory", "MEMORY.md"), "0123456789", "utf8");

    const estimate = await estimateExport(sourceRoot);
    expect(estimate.attachments).toBe(5000);
    expect(estimate.sessions).toBe(10); // 会话正文＝sessions/ 顶层的对话文本（这里的 s1.json）
    expect(estimate.memory).toBe(10);
    expect(estimate.assets).toBeGreaterThan(0); // agent.md / manifest / self-improve skill
    expect(estimate.system).toBe(0); // 这台临时数据根里没有共享池
    // 资产不含会话与附件（它们不是 git 里的东西），否则「资产」那一格会重复计数。
    expect(estimate.assets).toBeLessThan(estimate.attachments);
  });

  it("sessions/ 下的目录（env 依赖、workflow-runs 运行记录）不算会话：不进包、也不计入估算", async () => {
    // 复刻 `代码动画`：为了不把 node_modules 提交进资产，把依赖装进了唯一被 gitignore 的 sessions/（攒到 906MB）。
    const modules = path.join(sourceRoot, "sessions", "env", "remotion-demo", "node_modules", "@rspack");
    await mkdir(modules, { recursive: true });
    await writeFile(path.join(modules, "binding.node"), randomBytes(200_000));
    await mkdir(path.join(sourceRoot, "sessions", "workflow-runs", "s1"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "workflow-runs", "s1", "run.json"), "{}", "utf8");
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), '{"hello":"world"}', "utf8");
    await writeFile(path.join(sourceRoot, "sessions", "s1.e1.ndjson"), '{"event":1}\n', "utf8");
    // 收件箱是与会话快照同目录的旁路文件，不是会话正文：导出/导入都不能带上它，否则导入方会
    // 把源机器上的待汇报当成自己的，凭空开一轮引用不存在日志的「汇报」。
    await writeFile(path.join(sourceRoot, "sessions", "s1.inbox.json"), '[{"id":"i1","instruction":"x","notice":"x","createdAt":"2026-10-01T00:00:00.000Z"}]', "utf8");

    // 估算只数对话文本（两个文件），与 env/、workflow-runs/ 的 200KB 无关，也不含收件箱旁路。
    const estimate = await estimateExport(sourceRoot);
    expect(estimate.sessions).toBe(Buffer.byteLength('{"hello":"world"}') + Buffer.byteLength('{"event":1}\n'));

    const pack = path.join(tmp, "demo.zip");
    await exportAgent(sourceRoot, pack, { includeAttachments: false });
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const imported = path.join(agentsRoot, "demo", "sessions");
    // 只落下两个对话文本文件：没有 env/（依赖）、也没有 workflow-runs/（运行记录）。
    expect((await readdir(imported)).sort()).toEqual(["s1.e1.ndjson", "s1.json"]);
    expect(await readFile(path.join(imported, "s1.json"), "utf8")).toContain("world");
    // 包只有几百字节级：那 200KB 的依赖确实没跟着走。
    expect((await stat(pack)).size).toBeLessThan(100_000);
  });

  it("只带会话、不带附件：想接着聊，但不想把几百 MB 的原件一起搬走", async () => {
    await mkdir(path.join(sourceRoot, "sessions", "attachments", "s1"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), '{"hello":"world"}', "utf8");
    await writeFile(path.join(sourceRoot, "sessions", "attachments", "s1", "clip.mp4"), randomBytes(2048));
    await mkdir(path.join(sourceRoot, "memory"), { recursive: true });
    await writeFile(path.join(sourceRoot, "memory", "MEMORY.md"), "- 喜欢简洁\n", "utf8");

    const pack = path.join(tmp, "demo.zip");
    const result = await exportAgent(sourceRoot, pack, { includeAttachments: false });
    expect(result.warnings.join("")).toMatch(/会话、记忆/);
    expect(result.warnings.join("")).not.toMatch(/附件/);

    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
    const imported = path.join(agentsRoot, "demo");
    expect(await readFile(path.join(imported, "sessions", "s1.json"), "utf8")).toContain("world");
    expect(await readFile(path.join(imported, "memory", "MEMORY.md"), "utf8")).toContain("简洁");
    // 附件目录整个没进去（不是进去一个空壳）。
    expect(await readdir(path.join(imported, "sessions"))).not.toContain("attachments");
    expect((await new GitRepository(imported).status()).clean).toBe(true);
  });

  it("只带附件、不带会话正文：附件落在 sessions/attachments/ 下，照样能被导入方读到", async () => {
    await mkdir(path.join(sourceRoot, "sessions", "attachments", "s1"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), '{"hello":"world"}', "utf8");
    await writeFile(path.join(sourceRoot, "sessions", "attachments", "s1", "clip.mp4"), "video-bytes", "utf8");

    const pack = path.join(tmp, "demo.zip");
    await exportAgent(sourceRoot, pack, { includeSessions: false, includeMemory: false });
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const sessions = path.join(agentsRoot, "demo", "sessions");
    // 会话正文没带，但它的目录还是会被建出来（附件的父目录就是 sessions/）。
    expect(await readdir(sessions)).toEqual(["attachments"]);
    expect(await readFile(path.join(sessions, "attachments", "s1", "clip.mp4"), "utf8")).toBe("video-bytes");
    expect((await readdir(path.join(agentsRoot, "demo"))).includes("memory")).toBe(false);
  });

  it("不要资产时只得到一份数据备份：明确告警，且这份包导入不回来", async () => {
    await mkdir(path.join(sourceRoot, "sessions"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), "{}", "utf8");

    const pack = path.join(tmp, "data-only.zip");
    const result = await exportAgent(sourceRoot, pack, { includeAssets: false });
    expect(result.warnings.join("")).toMatch(/只能当数据备份/);
    await expect(importAgentPack(agentsRoot, pack, { knownConnectionIds: [] })).rejects.toThrow(/repo\.bundle/);
  });

  it("什么都没勾时直接拒绝，而不是产出一个空包", async () => {
    const pack = path.join(tmp, "empty.zip");
    await expect(exportAgent(sourceRoot, pack, { includeAssets: false, includeSessions: false, includeAttachments: false, includeMemory: false }))
      .rejects.toBeInstanceOf(ConflictError);
  });

  it("restores assets only when restoreState is false, even if the pack carries state", async () => {
    await mkdir(path.join(sourceRoot, "sessions"), { recursive: true });
    // 连「正在跑」的快照也不该被搬：换个机器没有那一轮，状态只能是假的。
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), JSON.stringify({ id: "s1", executionStatus: "running", messages: [] }), "utf8");
    await mkdir(path.join(sourceRoot, "memory"), { recursive: true });
    await writeFile(path.join(sourceRoot, "memory", "MEMORY.md"), "- 用户喜欢简洁\n", "utf8");

    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [], restoreState: false });

    const entries = await readdir(path.join(agentsRoot, "demo"));
    expect(entries).not.toContain("sessions");
    expect(entries).not.toContain("memory");
    expect((await new GitRepository(path.join(agentsRoot, "demo")).status()).clean).toBe(true);
  });

  it("包里「导出时还在跑」的会话，导入后标成已取消，不会顶着「运行中」自己开跑", async () => {
    // 实测 2026-11-08：导出 computer-use-agent 时两个会话正好在中途，导入到 Windows 后它们一直顶着
    // 「运行中」（`/api/events` 的 snapshot 直接读盘上的 executionStatus），看着就像刚导入就自己开跑。
    const running = {
      id: "s1", agent: "demo", agentRoot: "/elsewhere/demo", agentRevision: "x", runtime: "pi-sdk",
      status: "active", executionStatus: "running", activeExecutionId: "e1", runtimeSessionId: "rt-from-source",
      messages: [
        { id: "m1", role: "user", text: "开始吧", status: "completed", createdAt: "2026-11-07T15:00:00.000Z" },
        { id: "m2", role: "assistant", text: "好的", status: "completed", createdAt: "2026-11-07T15:00:05.000Z" },
        { id: "m3", role: "user", text: "再优化", status: "running", executionId: "e1", createdAt: "2026-11-07T15:01:00.000Z" },
      ],
      createdAt: "2026-11-07T15:00:00.000Z", updatedAt: "2026-11-07T15:01:00.000Z",
    };
    await mkdir(path.join(sourceRoot, "sessions"), { recursive: true });
    await writeFile(path.join(sourceRoot, "sessions", "s1.json"), JSON.stringify(running), "utf8");
    // 另一个已经跑完、但还带着来源机运行时句柄的会话：句柄拿不到，必须清掉；状态不能动。
    const { activeExecutionId: _drop, ...done } = running;
    await writeFile(path.join(sourceRoot, "sessions", "s2.json"), JSON.stringify({ ...done, id: "s2", executionStatus: "succeeded", messages: [] }), "utf8");

    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    const result = await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const parked = JSON.parse(await readFile(path.join(agentsRoot, "demo", "sessions", "s1.json"), "utf8"));
    expect(parked.executionStatus).toBe("cancelled");
    expect(parked.activeExecutionId).toBeUndefined();
    expect(parked.runtimeSessionId).toBeUndefined();
    expect(parked.messages.find((message: { id: string }) => message.id === "m3").status).toBe("cancelled");
    expect(parked.messages.find((message: { id: string }) => message.id === "m2").status).toBe("completed");
    expect(parked.lastError).toMatch(/never finished/);

    const finished = JSON.parse(await readFile(path.join(agentsRoot, "demo", "sessions", "s2.json"), "utf8"));
    expect(finished.executionStatus).toBe("succeeded");
    expect(finished.runtimeSessionId).toBeUndefined();

    // 被改过这件事得说出来：用户看到会话是「已取消」，得知道这不是平台把活弄丢了。
    expect(result.warnings.join("")).toMatch(/1 个会话/);
  });
});

describe("Agent export — 资产快照（默认）", () => {
  /**
   * 2MB 的假成片，内容和 mp4 一样**压不动**（随机字节）。全零/重复字节会被 git 的 zlib 压到几百字节，
   * 那样测出来的就不是「体积」了。每次都要新的一份：相同内容 git 只存一个 blob，历史不会变大。
   */
  const big = (): Buffer => randomBytes(2 * 1024 * 1024);

  /** 把一个产物**提交进历史**（存量 Agent 的真实处境：先 commit 了才加 .gitignore）。 */
  async function commitArtifact(relative: string, bytes: Buffer): Promise<void> {
    await mkdir(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
    await writeFile(path.join(sourceRoot, relative), bytes);
    await gitRun(sourceRoot, ["add", "-f", "--", relative]);
    await gitRun(sourceRoot, ["commit", "-m", `render ${relative}`]);
  }

  it("包内只有一个提交，且体积不随历史里的产物增长", async () => {
    // 三次「渲染 + 提交」，历史里攒了 6MB 产物，还有一个未提交的产物躺在工作区。
    await commitArtifact("artifacts/demos/pelican-3d.mp4", big());
    await commitArtifact("artifacts/demos/pelican-3d.gif", big());
    await commitArtifact("artifacts/demos/pelican-bicycle.gif", big());
    await writeFile(path.join(sourceRoot, "artifacts", "demos", "draft.mp4"), big());
    expect((await gitRun(sourceRoot, ["rev-list", "--count", "HEAD"])).trim()).toBe("4");

    const pack = path.join(tmp, "assets.zip");
    const exported = await exportAgent(sourceRoot, pack, { includeState: false });
    // 6MB 历史 + 2MB 未跟踪产物，一个都不该进包。
    expect(exported.bytes).toBeLessThan(2 * 1024 * 1024);

    const result = await importAgentPack(agentsRoot, pack, { knownConnectionIds: ["00000000-0000-0000-0000-000000000000"] });
    const imported = path.join(agentsRoot, result.name);
    // 只有一个提交 = 没有历史。
    expect((await gitRun(imported, ["rev-list", "--count", "HEAD"])).trim()).toBe("1");
    expect((await new GitRepository(imported).status()).clean).toBe(true);
    // 产物一个都没进来。
    const entries = await readdir(imported);
    expect(entries).not.toContain("artifacts");
    // 资产本身完整（含 .gitignore —— 它让导入方以后也不会把产物收进 git）。
    expect(await readFile(path.join(imported, "agent.md"), "utf8")).toContain("我是 demo。");
    expect(await readFile(path.join(imported, ".gitignore"), "utf8")).toContain("artifacts/");

    // 对照：逃生口 --with-history 才会把历史（连同其中的产物）打包，包一下就大了。
    const full = path.join(tmp, "history.zip");
    const withHistory = await exportAgent(sourceRoot, full, { includeState: false, withHistory: true });
    // 历史 6MB vs 快照几 KB：差距就是「历史里的产物」这件事的全部代价。
    expect(withHistory.bytes).toBeGreaterThan(exported.bytes * 10);
    expect(withHistory.warnings.join("")).toMatch(/全部 git 历史/);
  });

  /**
   * `.agent/local.json` 是**机器本地**设置（记忆上限等）：它指向本机的连接 id / 是调参而不是资产。
   * 导出必须把它挡在包外——验收判据见 docs/详细设计/25-设置模型设计.md §9.4。
   *
   * 双保险的理由：快照走 `git archive`（只认提交与 .gitignore），`--with-history` 走
   * `bundleWithWorktree`（`--exclude-standard`，**只看 .gitignore**）——老工作区没被补到
   * `.agent/local.json` 时，光靠 .gitignore 这一条会漏，所以 `EXCLUDED_FROM_PACK` 里也列了一份。
   */
  it("never packs .agent/local.json (machine-local settings are not an asset)", async () => {
    await mkdir(path.join(sourceRoot, ".agent"), { recursive: true });
    await writeFile(path.join(sourceRoot, ".agent", "local.json"), '{"memory":{"hot":2400}}\n', "utf8");
    // 工作区自己的 .gitignore 先别带它，模拟"存量工作区还没被启动期 repair 补过"。
    const ignoreFile = path.join(sourceRoot, ".gitignore");
    const ignore = await readFile(ignoreFile, "utf8");
    await writeFile(ignoreFile, ignore.replace(".agent/local.json\n", ""), "utf8");
    await gitRun(sourceRoot, ["add", "-A"]);
    await gitRun(sourceRoot, ["commit", "-m", "local settings"]);

    for (const withHistory of [false, true]) {
      const pack = path.join(tmp, withHistory ? "local-history.zip" : "local.zip");
      await exportAgent(sourceRoot, pack, { includeState: false, withHistory });
      const result = await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
      const imported = path.join(agentsRoot, result.name);
      const stat = await readFile(path.join(imported, ".agent", "local.json"), "utf8").catch(() => null);
      expect(stat, `withHistory=${withHistory}`).toBeNull();
      await rm(imported, { recursive: true, force: true });
    }
  });

  it("attaches no history, so a fresh import starts a brand-new repository", async () => {
    const pack = path.join(tmp, "assets.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
    // 导入后的仓库和源仓库没有任何共同提交（不同 revision 不是巧合，是根本没有历史）。
    const imported = path.join(agentsRoot, "demo");
    expect(await new GitRepository(imported).currentRevision())
      .not.toBe(await new GitRepository(sourceRoot).currentRevision());
  });

  it("keeps a real local branch, so an imported Agent is not on a detached HEAD", async () => {
    const branch = (await gitRun(sourceRoot, ["branch", "--show-current"])).trim();
    const pack = path.join(tmp, "assets.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
    expect((await gitRun(path.join(agentsRoot, "demo"), ["branch", "--show-current"])).trim()).toBe(branch);
  });

  it("keeps the executable bit assets rely on", async () => {
    await mkdir(path.join(sourceRoot, "scripts"), { recursive: true });
    await writeFile(path.join(sourceRoot, "scripts", "notify.sh"), "#!/bin/sh\necho hi\n");
    await chmod(path.join(sourceRoot, "scripts", "notify.sh"), 0o755);

    const pack = path.join(tmp, "assets.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const mode = (await stat(path.join(agentsRoot, "demo", "scripts", "notify.sh"))).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  it("未跟踪的过程目录不进包、但会在 warnings 里点名；未跟踪的真资产照样带走", async () => {
    // 复刻 `代码动画`：`work/` 下 295 个未跟踪的动画过程文件（样张 PNG、mock 帧 HTML、地图数据包）
    // 把导出包从 ~1MB 撑到 33MB。同一次导出里 `knowledge/` 的未跟踪简报必须照常带走 ——
    // 收窄不能连真资产一起丢。
    const junk = randomBytes(3 * 1024 * 1024);
    await mkdir(path.join(sourceRoot, "work", "fig5"), { recursive: true });
    await writeFile(path.join(sourceRoot, "work", "fig5", "frame.html"), junk);
    await mkdir(path.join(sourceRoot, "knowledge", "tech-radar"), { recursive: true });
    await writeFile(path.join(sourceRoot, "knowledge", "tech-radar", "briefing.md"), "# briefing\n");
    // 顶层：文档算资产，随手下来的二进制不算。
    await writeFile(path.join(sourceRoot, "notes.md"), "# 顶层笔记\n");
    await writeFile(path.join(sourceRoot, "model.zip"), randomBytes(1024));

    const pack = path.join(tmp, "assets.zip");
    const exported = await exportAgent(sourceRoot, pack, { includeState: false });
    expect(exported.warnings.join("")).toContain("work/fig5/frame.html");
    expect(exported.warnings.join("")).toContain("model.zip");
    // 估算与打包用同一套规则：过程目录不在「资产」里，用户勾之前就不会看到一个 3MB 的数字。
    expect((await estimateExport(sourceRoot)).assets).toBeLessThan(1024 * 1024);

    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
    const imported = path.join(agentsRoot, "demo");
    expect(await readdir(path.join(imported, "work")).catch(() => [])).toEqual([]);
    expect(await readFile(path.join(imported, "knowledge", "tech-radar", "briefing.md"), "utf8")).toBe("# briefing\n");
    expect(await readFile(path.join(imported, "notes.md"), "utf8")).toBe("# 顶层笔记\n");
    expect(await readdir(path.join(imported, "model.zip")).catch(() => [])).toEqual([]);
  });

  it("tmp/ 与「同一种东西的其它叫法」都不算资产：虚拟环境、浏览器临时目录", async () => {
    // `语音工作室/tools/chatterbox-venv` 的实况：387MB 的 Python venv，因为不叫 `.venv/` 就进了包。
    await mkdir(path.join(sourceRoot, "tools", "chatterbox-venv", "lib"), { recursive: true });
    await writeFile(path.join(sourceRoot, "tools", "chatterbox-venv", "lib", "python.py"), "x".repeat(2048));
    await mkdir(path.join(sourceRoot, "tmp", ".chrome-render", "Default"), { recursive: true });
    await writeFile(path.join(sourceRoot, "tmp", ".chrome-render", "Default", "Cache"), "x".repeat(2048));
    const git = new GitRepository(sourceRoot);
    await gitRun(sourceRoot, ["add", "-f", "tools", "tmp"]);

    const pack = path.join(tmp, "vendors.zip");
    await exportAgent(sourceRoot, pack, {});
    const imported = await importAgentPack(agentsRoot, pack, { knownConnectionIds: [], onConflict: "rename" });
    const root = path.join(agentsRoot, imported.name);
    expect(await readdir(path.join(root, "tools", "chatterbox-venv")).catch(() => [])).toEqual([]);
    expect(await readdir(path.join(root, "tmp")).catch(() => [])).toEqual([]);

    // 新建 / fork 的工作区自带这五档目录：规则说「写这里」，目录就得先存在，否则 Agent 只能自己新开一个。
    const workspace = new AgentWorkspace(path.join(tmp, "fresh"));
    await workspace.ensure();
    for (const dir of ["artifacts", "tmp", "tasks"]) {
      expect((await stat(path.join(tmp, "fresh", dir))).isDirectory(), dir).toBe(true);
    }
  });

  it("tasks/ 是过程记录：即使已经提交过，也不进包、不计入资产、并写进 .gitignore", async () => {
    // 复刻 `宣传运营`：一支宣传片的 `tasks/<任务>/` 里躺着 Chrome 渲染临时目录（48MB）与 348 张
    // 中间帧（59MB），它们被 `git add` 过（那时 tasks/ 还是资产），于是导出弹窗显示「资产 116MB」。
    const junk = randomBytes(2 * 1024 * 1024);
    await mkdir(path.join(sourceRoot, "tasks", "2026-11-09-reel", "render-frames"), { recursive: true });
    await writeFile(path.join(sourceRoot, "tasks", "2026-11-09-reel", "reel.mp4"), junk);
    await writeFile(path.join(sourceRoot, "tasks", "2026-11-09-reel", "render-frames", "frame-00001.png"), junk);
    await writeFile(path.join(sourceRoot, "tasks", "backlog.md"), "# 台账\n");
    const git = new GitRepository(sourceRoot);
    // 断言的前半段要的是「历史上真的进过索引」：白名单会拒，所以直接 add -f 复刻存量 Agent。
    await gitRun(sourceRoot, ["add", "-f", "tasks"]);
    await gitRun(sourceRoot, ["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", "old tasks"]);

    // 1) 估算与打包用同一套规则：这 4MB 不该出现在「资产」那一格。
    expect((await estimateExport(sourceRoot)).assets).toBeLessThan(1024 * 1024);

    const pack = path.join(tmp, "tasks.zip");
    await exportAgent(sourceRoot, pack, { includeState: false });
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
    const imported = path.join(agentsRoot, "demo");
    expect(await readdir(path.join(imported, "tasks")).catch(() => [])).toEqual([]);

    // 2) 存量工作区退出索引之后，**整机迁移包**（--with-history，走 git clone + 历史）也不能带它：
    //    克隆检出来的是旧 HEAD，剪掉「不在索引里的目录」这一步不做，59MB 中间帧就照样搬走。
    await git.removeFromIndex(["tasks/backlog.md", "tasks/2026-11-09-reel/reel.mp4", "tasks/2026-11-09-reel/render-frames/frame-00001.png"]);
    await git.addPaths([".gitignore"]);
    await git.commit("chore: tasks/ 退出索引");
    const historyPack = path.join(tmp, "tasks-history.zip");
    await exportAgent(sourceRoot, historyPack, { withHistory: true });
    const historyImport = await importAgentPack(agentsRoot, historyPack, { knownConnectionIds: [], onConflict: "rename" });
    expect(await readdir(path.join(agentsRoot, historyImport.name, "tasks")).catch(() => [])).toEqual([]);
    // 但历史本身必须完整：剪的是检出内容，不是 git 历史（「历史里没有」和「现在不带」是两回事）。
    expect(await gitRun(path.join(agentsRoot, historyImport.name), ["log", "--oneline"])).toContain("old tasks");

    // 3) 工作区里的 tasks/ 进了忽略清单，新建 / fork 出来的 Agent 不会再把过程件版本化。
    expect((await readFile(path.join(sourceRoot, ".gitignore"), "utf8")).split(/\r?\n/)).toContain("tasks/");
    expect(await git.untracked()).not.toContain("tasks/backlog.md");
  });

  it("任意层级的 node_modules / __pycache__ 都不进包，即使工作区的 .gitignore 没覆盖到", async () => {
    // 老工作区的 `.gitignore` 可能还没有那几行（只有启动扫描会补），导出侧不能只靠它。
    await writeFile(path.join(sourceRoot, ".gitignore"), "sessions/\nmemory/\n", "utf8");
    await mkdir(path.join(sourceRoot, "node_modules", "dep"), { recursive: true });
    await writeFile(path.join(sourceRoot, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    await mkdir(path.join(sourceRoot, "skills", "x", "__pycache__"), { recursive: true });
    await writeFile(path.join(sourceRoot, "skills", "x", "__pycache__", "m.cpython-314.pyc"), randomBytes(2048));

    const pack = path.join(tmp, "assets.zip");
    await exportAgent(sourceRoot, pack, { includeState: false });
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });
    const imported = path.join(agentsRoot, "demo");
    expect(await readdir(path.join(imported, "node_modules")).catch(() => [])).toEqual([]);
    expect(await readdir(path.join(imported, "skills", "x", "__pycache__")).catch(() => [])).toEqual([]);
  });

  // 这条要真往 git 里塞 21MB 随机字节再打包（本机单独跑 ~1.7s）。全量套件并行跑时会撞穿默认
  // 5s 的超时——是机器慢，不是断言松，所以只放大这一条的预算，别把整包超时放宽。
  it("warns with the biggest paths when the assets themselves blow the size budget", { timeout: 20_000 }, async () => {
    // 阈值 20MB：往资产里塞一个 21MB 的文件，导出应当成功但点名它。
    // 用随机字节（git 的 zlib 会把全零压到几百字节，那样测的就不是体积了）。
    await writeFile(path.join(sourceRoot, "knowledge", "big.bin"), randomBytes(21 * 1024 * 1024));
    const pack = path.join(tmp, "assets.zip");
    const exported = await exportAgent(sourceRoot, pack, { includeState: false });
    expect(exported.bytes).toBeGreaterThan(20 * 1024 * 1024);
    expect(exported.warnings.join("")).toMatch(/超过 20\.0MB 阈值/);
    expect(exported.warnings.join("")).toContain("knowledge/big.bin");
  });
});

describe("artifacts/ 默认不进 git", () => {
  it("新建/fork 的工作区里 .gitignore 带 artifacts/，产物不出现在 git status 里", async () => {
    const ignore = (await readFile(path.join(sourceRoot, ".gitignore"), "utf8")).split(/\r?\n/);
    expect(ignore).toContain("artifacts/");
    expect(ignore).toContain("sessions/");
    expect(ignore).toContain("memory/");

    await mkdir(path.join(sourceRoot, "artifacts", "demos"), { recursive: true });
    await writeFile(path.join(sourceRoot, "artifacts", "demos", "a.mp4"), "not-a-real-mp4");
    const git = new GitRepository(sourceRoot);
    expect(await git.untracked()).not.toContain("artifacts/demos/a.mp4");
    expect((await git.status()).clean).toBe(true);
  });

  it("给存量 Agent 补上 artifacts/ 而不动它原有的忽略项", async () => {
    const root = path.join(tmp, "legacy", "old");
    const workspace = new AgentWorkspace(root);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, ".gitignore"), "sessions/\nnode_modules/\n", "utf8");

    expect(await workspace.ensureStateIgnored()).toBe(true);
    const lines = (await readFile(path.join(root, ".gitignore"), "utf8")).split(/\r?\n/);
    expect(lines).toContain("sessions/");
    expect(lines).toContain("node_modules/");
    expect(lines).toContain("memory/");
    expect(lines).toContain("artifacts/");
    // 幂等：齐了就只读不写。
    expect(await workspace.ensureStateIgnored()).toBe(false);
  });
});

describe("Agent import", () => {
  it("still imports a legacy raw git bundle", async () => {
    const legacy = path.join(tmp, "legacy.agentpack");
    await new GitRepository(sourceRoot).bundle(legacy);

    const result = await importAgentPack(agentsRoot, legacy, { knownConnectionIds: [] });
    expect(result.name).toBe("demo");
    expect((await new GitRepository(path.join(agentsRoot, "demo")).status()).clean).toBe(true);
  });

  it("drops a model connection that does not exist here, and commits so the workspace stays clean", async () => {
    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    const result = await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    expect(result.warnings.join("")).toMatch(/模型/);
    const imported = path.join(agentsRoot, "demo");
    expect(await new AgentWorkspace(imported).readRuntimeConfig()).toEqual({ provider: "pi-sdk" });
    expect((await new GitRepository(imported).status()).clean).toBe(true);
    // The sanitize commit sits on top of the exported revision, so the help text stays truthful
    // while the workspace stays clean.
    expect(await new GitRepository(imported).currentRevision()).not.toBe(await new GitRepository(sourceRoot).currentRevision());
  });

  it("keeps a model whose connection exists here", async () => {
    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: ["00000000-0000-0000-0000-000000000000"] });
    expect((await new AgentWorkspace(path.join(agentsRoot, "demo")).readRuntimeConfig())?.model).toContain("deepseek");
  });

  it("refuses a pack with no self-improve entry", async () => {
    const root = path.join(tmp, "source", "broken");
    await makeAgent(root, "broken", { selfImprove: false });
    const pack = path.join(tmp, "broken.zip");
    await exportAgent(root, pack, {});
    await expect(importAgentPack(agentsRoot, pack)).rejects.toThrow(/self-improve/);
  });

  it("aborts on a name clash by default, replaces with a rollback copy, or renames", async () => {
    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack);

    await expect(importAgentPack(agentsRoot, pack)).rejects.toBeInstanceOf(ConflictError);
    const renamed = await importAgentPack(agentsRoot, pack, { onConflict: "rename" });
    expect(renamed.name).toBe("demo-2");

    const replaced = await importAgentPack(agentsRoot, pack, { onConflict: "replace" });
    expect(replaced.replaced).toBeTruthy();
    const entries = await readdir(agentsRoot);
    expect(entries.some((entry) => entry.startsWith(".replaced-demo-"))).toBe(true);
    expect(await readFile(path.join(agentsRoot, "demo", "agent.md"), "utf8")).toContain("我是 demo。");
  });

  it("renames on the way in, rewriting the manifest and the H1", async () => {
    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    const result = await importAgentPack(agentsRoot, pack, { name: "copied" });

    expect(result.renamed).toBe(true);
    const root = path.join(agentsRoot, "copied");
    expect(await new AgentWorkspace(root).readManifest()).toMatchObject({ name: "copied" });
    expect(await readFile(path.join(root, "agent.md"), "utf8")).toMatch(/^# copied$/m);
    expect((await new GitRepository(root).status()).clean).toBe(true);
  });

  it("refuses to shadow meta-agent", async () => {
    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    await expect(importAgentPack(agentsRoot, pack, { name: "meta-agent" })).rejects.toThrow(/meta-agent/);
  });

  it("让改名的副本跟着新身份名走：同一个包导两遍不会出两张都叫「小助手」的卡", async () => {
    const root = path.join(tmp, "source", "昵称源");
    await makeAgent(root, "nick", { displayName: "小助手" });
    const pack = path.join(tmp, "nick.zip");
    await exportAgent(root, pack, {});

    // 第一次：名字没变，包里的显示名照旧（那就是用户的叫法）。
    const first = await importAgentPack(agentsRoot, pack);
    expect(first.displayName).toBe("小助手");
    // 第二次：身份自动改成 -2，显示名不能继续叫「小助手」，否则两张卡重名。
    const second = await importAgentPack(agentsRoot, pack, { onConflict: "rename" });
    expect(second.name).toBe("nick-2");
    expect(second.displayName).toBe("nick-2");
    expect(second.warnings.join("")).toMatch(/显示名/);
    expect(await readFile(path.join(agentsRoot, "nick-2", ".agent", "manifest.yaml"), "utf8")).toContain("display_name: nick-2");
  });

  it("显示名撞了本机别的 Agent 就拒绝导入，而不是造出第二张同名卡", async () => {
    const alphaRoot = path.join(tmp, "source", "alpha-src");
    await makeAgent(alphaRoot, "alpha", { displayName: "小助手" });
    const alphaPack = path.join(tmp, "alpha.zip");
    await exportAgent(alphaRoot, alphaPack, {});
    await importAgentPack(agentsRoot, alphaPack);

    const betaRoot = path.join(tmp, "source", "beta-src");
    await makeAgent(betaRoot, "beta", { displayName: "小助手" });
    const betaPack = path.join(tmp, "beta.zip");
    await exportAgent(betaRoot, betaPack, {});

    // 身份名 beta 没冲突，但显示名已被 alpha 占着——静默改成别的名字比拒绝更糟。
    await expect(importAgentPack(agentsRoot, betaPack)).rejects.toBeInstanceOf(ConflictError);
    expect(await readdir(agentsRoot).then((entries) => entries.includes("beta"))).toBe(false);
  });

  it("produces an Agent the repository can fork", async () => {
    const pack = path.join(tmp, "demo.zip");
    await exportTo(pack);
    await importAgentPack(agentsRoot, pack, { knownConnectionIds: [] });

    const repository = new AgentRepository(agentsRoot);
    const child = await repository.fork("demo", { name: "child" });
    expect(child.name).toBe("child");
    expect((await new GitRepository(child.root).status()).clean).toBe(true);
  });
});
