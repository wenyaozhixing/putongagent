import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataRootNotice, prepareDataDir, resolveDataLayout, type DataLayout } from "../server/data-home.js";
import { AgentRepository } from "../engine/agent/repository.js";

const execFileAsync = promisify(execFile);

let tmp: string;
let repoRoot: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "proto-home-"));
  repoRoot = path.join(tmp, "repo");
  await mkdir(path.join(repoRoot, "agents", "demo"), { recursive: true });
  await writeFile(path.join(repoRoot, "agents", "demo", "agent.md"), "# demo\n");
  await mkdir(path.join(repoRoot, "meta-agent"), { recursive: true });
  await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta\n");
  await mkdir(path.join(repoRoot, "runtime"), { recursive: true });
  await writeFile(path.join(repoRoot, "runtime", "schedules.json"), "[]\n");
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

function layoutAt(root: string): DataLayout {
  return {
    dataRoot: root,
    agentsRoot: path.join(root, "agents"),
    runtimeRoot: path.join(root, "runtime"),
    metaAgentRoot: path.join(root, "agents", "meta-agent"),
  };
}

const missing = async (target: string): Promise<boolean> => !(await stat(target).catch(() => undefined));

describe("resolveDataLayout", () => {
  it("honours PROTO_AGENT_HOME first", () => {
    const layout = resolveDataLayout({ PROTO_AGENT_HOME: tmp, HOME: "/nope" }, repoRoot);
    expect(layout.dataRoot).toBe(path.resolve(tmp));
    expect(layout.agentsRoot).toBe(path.join(path.resolve(tmp), "agents"));
    expect(layout.metaAgentRoot).toBe(path.join(path.resolve(tmp), "agents", "meta-agent"));
  });

  it("falls back to the platform data home and keeps AGENTS_ROOT as an override", () => {
    const layout = resolveDataLayout({ HOME: "/home/u" }, repoRoot);
    expect(layout.dataRoot).toBe("/home/u/.local/share/proto-agent");
    const overridden = resolveDataLayout({ HOME: "/home/u", AGENTS_ROOT: "/tmp/agents-x" }, repoRoot);
    expect(overridden.agentsRoot).toBe(path.resolve("/tmp/agents-x"));
    expect(overridden.metaAgentRoot).toBe(path.join(path.resolve("/tmp/agents-x"), "meta-agent"));
  });

  it("把源码检出当数据根：代码在哪，数据就在哪", async () => {
    const checkout = path.join(tmp, "checkout");
    await mkdir(checkout, { recursive: true });
    await writeFile(path.join(checkout, "tsconfig.json"), "{}\n");

    const layout = resolveDataLayout({ HOME: "/home/u" }, checkout);
    expect(layout.dataRoot).toBe(checkout);
    expect(layout.agentsRoot).toBe(path.join(checkout, "agents"));
    // 显式指定仍然优先于检出。
    expect(resolveDataLayout({ HOME: "/home/u", PROTO_AGENT_HOME: "/tmp/elsewhere" }, checkout).dataRoot).toBe(path.resolve("/tmp/elsewhere"));
  });
});

describe("dataRootNotice", () => {
  it("数据根是源码检出时报出它，并说明运行的平台可能读的是另一份", async () => {
    const checkout = path.join(tmp, "checkout-notice");
    await mkdir(checkout, { recursive: true });
    await writeFile(path.join(checkout, "tsconfig.json"), "{}\n");

    const env = { HOME: "/home/u" };
    const lines = dataRootNotice(resolveDataLayout(env, checkout), env);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`# data root: ${checkout}`);
    expect(lines[1]).toContain("PROTO_AGENT_HOME");
  });

  it("显式给了 PROTO_AGENT_HOME 就只报数据根，不再啰嗦", () => {
    const live = path.join(tmp, "live-data");
    const env = { HOME: "/home/u", PROTO_AGENT_HOME: live };
    expect(dataRootNotice(resolveDataLayout(env, repoRoot), env)).toEqual([`# data root: ${path.resolve(live)}`]);
  });

  it("打包产物（数据根不是检出）只说一行", () => {
    const env = { HOME: path.join(tmp, "home") };
    const layout = resolveDataLayout(env, repoRoot);
    expect(dataRootNotice(layout, env)).toEqual([`# data root: ${layout.dataRoot}`]);
  });
});

describe("prepareDataDir", () => {
  it("数据根是检出、而旧平台数据目录里还有数据时，说一句（不自动搬）", async () => {
    const data = path.join(tmp, "checkout");
    await mkdir(data, { recursive: true });
    await writeFile(path.join(data, "tsconfig.json"), "{}\n"); // 有构建配置 → 算"源码检出"
    const home = path.join(tmp, "home");
    const oldAgents = path.join(home, ".local", "share", "proto-agent", "agents", "someone");
    await mkdir(oldAgents, { recursive: true });

    const lines: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => lines.push(m), { HOME: home });

    expect(lines.join("\n")).toMatch(/旧平台数据目录/);
    expect(await missing(oldAgents)).toBe(false); // 只说不搬：旧目录原封不动
  });

  it("数据根不是检出、旧目录也没数据时，不啰嗦", async () => {
    const lines: string[] = [];
    await prepareDataDir(layoutAt(path.join(tmp, "plain")), repoRoot, (m) => lines.push(m), { HOME: path.join(tmp, "home2") });
    expect(lines.join("\n")).not.toMatch(/旧平台数据目录/);
  });

  it("安装时把发行包自带的共享池拷到数据根：没有就拷，有了就不碰（升级归元智能体）", async () => {
    const template = path.join(repoRoot, "shared-pool");
    await mkdir(path.join(template, "skills", "verify"), { recursive: true });
    await writeFile(path.join(template, "shared-pool.yaml"), "version: 1\n");
    await writeFile(path.join(template, "skills", "verify", "SKILL.md"), "v1\n");
    const data = path.join(tmp, "data");
    const pool = path.join(data, "shared-pool");

    const first: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => first.push(m));
    expect(await readFile(path.join(pool, "skills", "verify", "SKILL.md"), "utf8")).toBe("v1\n");
    expect(first.join("\n")).toMatch(/Seeded the shared pool/);
    // 装完记下基线（版本 + 逐文件内容），元智能体升级时靠它判断谁被改过。
    // 基线放在池目录里，跟着池一起原子替换——放 runtime/ 会和池各写一次而脱钩。
    const state = JSON.parse(await readFile(path.join(pool, ".pool-state.json"), "utf8"));
    expect(state.version).toBe(1);
    expect(Object.keys(state.files)).toContain("skills/verify/SKILL.md");

    // 内容一致：不重写（池只读，启动不该改这台机器的数据）。
    const second: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => second.push(m));
    expect(second.join("\n")).not.toMatch(/shared pool/);

    // 发行包里换代了：启动**也不碰**。要不要升级、哪些改动要保留，是元智能体的事（pool upgrade）。
    await writeFile(path.join(template, "shared-pool.yaml"), "version: 2\n");
    await writeFile(path.join(template, "skills", "verify", "SKILL.md"), "v2\n");
    const third: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => third.push(m));
    expect(await readFile(path.join(pool, "skills", "verify", "SKILL.md"), "utf8")).toBe("v1\n");
    expect(third.join("\n")).not.toMatch(/shared pool/);
  });

  it("启动时给「早于 memory/ 忽略项」的已有 Agent 补上忽略规则，并提交掉", async () => {
    const data = path.join(tmp, "data");
    const demo = path.join(data, "agents", "demo");
    await mkdir(demo, { recursive: true });
    await writeFile(path.join(demo, "agent.md"), "# demo\n");
    // 它是旧版本建的：.gitignore 里只有 sessions/，而且不会再跑 ensure()。
    await writeFile(path.join(demo, ".gitignore"), "sessions/\n");
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: demo });
    await git(["init"]);
    await git(["add", "-A"]);
    await git(["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", "foundation"]);

    const lines: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => lines.push(m));

    expect(await readFile(path.join(demo, ".gitignore"), "utf8")).toBe("sessions/\nmemory/\nartifacts/\ntasks/\ntmp/\n.agent/local.json\nnode_modules/\n.venv/\n__pycache__/\n");
    expect(lines.join("\n")).toMatch(/忽略项/);
    // 关键：补完是**提交掉的**。一份未提交的 .gitignore 会让那个工作区永久显脏（现在不挡 fork，但会一直骗人）。
    expect((await git(["status", "--porcelain"])).stdout.trim()).toBe("");
    expect((await git(["log", "-1", "--format=%s"])).stdout.trim()).toBe("chore(platform): 补工作区忽略项");
    // 幂等：再跑一次不再写、不再提交。
    await prepareDataDir(layoutAt(data), repoRoot, (m) => lines.push(m));
    expect((await git(["log", "--format=%s"])).stdout.trim().split("\n")).toHaveLength(2);
  });

  it("启动时给「记忆还是空」的已有 Agent 补上用法说明，有记忆的一律不动", async () => {
    const data = path.join(tmp, "data");
    const blank = path.join(data, "agents", "blank");
    const kept = path.join(data, "agents", "kept");
    const blankEmptyFile = path.join(data, "agents", "blank-file");
    for (const dir of [blank, kept, blankEmptyFile]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "agent.md"), "# a\n");
    }
    // 根本没 memory/ 目录、只有一个空 MEMORY.md、及已经有记忆的，三种旧工作区都要覆盖。
    await mkdir(path.join(blankEmptyFile, "memory"), { recursive: true });
    await writeFile(path.join(blankEmptyFile, "memory", "MEMORY.md"), "\n");
    await mkdir(path.join(kept, "memory"), { recursive: true });
    await writeFile(path.join(kept, "memory", "MEMORY.md"), "- 用户喜欢简洁\n");

    const lines: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => lines.push(m));

    for (const dir of [blank, blankEmptyFile]) {
      expect(await readFile(path.join(dir, "memory", "MEMORY.md"), "utf8")).toContain("【用法】");
    }
    // 记忆是用户的事实：有内容就不碰。
    expect(await readFile(path.join(kept, "memory", "MEMORY.md"), "utf8")).toBe("- 用户喜欢简洁\n");
    expect(lines.join("\n")).toContain("补上使用说明");
    expect(lines.join("\n")).toContain("blank-file");

    // 幂等：第二轮没有可补的，就不再多说一句。
    const again: string[] = [];
    await prepareDataDir(layoutAt(data), repoRoot, (m) => again.push(m));
    expect(again.join("\n")).not.toContain("补上使用说明");
  });

  it("把元智能体种进 agents/ 并给它自己的 git；不再把检出里的 agents/ 搬过来", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    // 模板被复制进 agents/ ——它现在就是个普通 Agent，和别人同在一个目录。
    expect(await readFile(path.join(data, "agents", "meta-agent", "agent.md"), "utf8")).toBe("# meta\n");
    // 而且它自带 git：revision 从它自己的仓库解析，不再借数据根的。
    expect(await readFile(path.join(data, "agents", "meta-agent", ".git", "HEAD"), "utf8")).toContain("ref:");
    // 数据目录是唯一运行来源：检出里那份 agents/ 不会再被复制过来，避免同一个 Agent 出现两份。
    expect(await missing(path.join(data, "agents", "demo"))).toBe(true);
    expect(await missing(path.join(data, "runtime", "schedules.json"))).toBe(true);
  });

  it("元智能体没被动过时跟随模板——新技能会自动升进来", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");

    // 平台发新版：模板改了 agent.md，还多了个技能。
    await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta v2\n");
    await mkdir(path.join(repoRoot, "meta-agent", "skills", "runtime-ops"), { recursive: true });
    await writeFile(path.join(repoRoot, "meta-agent", "skills", "runtime-ops", "SKILL.md"), "# runtime-ops\n");

    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# meta v2\n");
    expect(await readFile(path.join(live, "skills", "runtime-ops", "SKILL.md"), "utf8")).toBe("# runtime-ops\n");
    // 更新落成一次提交，工作区仍然干净（否则它自己的自进化提交会被挡）。
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: live });
    expect((await git(["status", "--porcelain"])).stdout.trim()).toBe("");
    expect((await git(["log", "--format=%s"])).stdout).toContain("update meta-agent from template");
  });

  it("跟随模板时只覆盖/新增，绝不删掉模板里没有的文件", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: live });
    // 这份副本里有一个模板不带、但已提交的文件（历史上正是这种"平台签名的提交里夹着别的东西"
    // 让镜像把它删掉了）。更新只许覆盖/新增，不许删。
    await mkdir(path.join(live, "skills", "kept"), { recursive: true });
    await writeFile(path.join(live, "skills", "kept", "SKILL.md"), "# kept\n");
    await git(["add", "-A"]);
    await git(["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", "seed meta-agent"]);

    await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta v2\n");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# meta v2\n");
    expect(await readFile(path.join(live, "skills", "kept", "SKILL.md"), "utf8")).toBe("# kept\n");
  });

  it("模板一字未改、副本只是多了个自己的文件时，不因空提交而崩（回归）", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: live });
    // 副本里多一个模板没有、但已提交的文件 → 指纹与模板不同，可 overlay 只增不删，叠完无变化。
    await mkdir(path.join(live, "skills", "extra"), { recursive: true });
    await writeFile(path.join(live, "skills", "extra", "SKILL.md"), "# extra\n");
    await git(["add", "-A"]);
    await git(["-c", "user.name=p", "-c", "user.email=p@x", "commit", "-m", "seed meta-agent"]);

    // 以前这里 `git commit` 空提交退出码非 0，被当成致命错误，直接让服务启动失败。
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    expect(await readFile(path.join(live, "skills", "extra", "SKILL.md"), "utf8")).toBe("# extra\n");
    // 没有制造多余提交，工作区仍干净。
    expect((await git(["log", "--format=%s"])).stdout.trim().split("\n")).toHaveLength(2);
    expect((await git(["status", "--porcelain"])).stdout.trim()).toBe("");
  });

  it("副本里有指向目录的符号链接（venv 的 lib64）时仍然能启动（回归）", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    // 2026-11-13 实测：元智能体在 tmp/ 下建了个 python venv，里面有 `lib64 -> lib`。
    // 指纹把非目录项一律 readFile，读到这个链接就 EISDIR，整个服务起不来（watchdog 无限重启）。
    await mkdir(path.join(live, "tmp", "venv", "lib"), { recursive: true });
    await writeFile(path.join(live, "tmp", "venv", "pyvenv.cfg"), "home = /usr/bin\n");
    await symlink("lib", path.join(live, "tmp", "venv", "lib64"), "dir");

    await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta v2\n");
    await expect(prepareDataDir(layoutAt(data), repoRoot, () => {})).resolves.toBeTruthy();
    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# meta v2\n");
  });

  it("元智能体动过之后就不跟模板了——自进化优先", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: live });
    // 它自进化了一次：一个非平台写的提交。
    await writeFile(path.join(live, "agent.md"), "# evolved\n");
    await git(["add", "-A"]);
    await git(["-c", "user.name=x", "-c", "user.email=x@y", "commit", "-m", "self-improve: 改了自己"]);

    await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta v2\n");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# evolved\n");
  });

  it("有未提交改动也不动它（那是别人正在写的东西）", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    await writeFile(path.join(live, "agent.md"), "# wip\n");

    await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta v2\n");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# wip\n");
  });

  it("迁移过来的那份永不跟模板——它可能带着自己的历史", async () => {
    const data = path.join(tmp, "data");
    await mkdir(path.join(data, "meta-agent", ".agent"), { recursive: true });
    await writeFile(path.join(data, "meta-agent", "agent.md"), "# evolved\n");
    await writeFile(path.join(data, "meta-agent", ".agent", "manifest.yaml"), "name: meta-agent\n", "utf8");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# evolved\n");

    await writeFile(path.join(repoRoot, "meta-agent", "agent.md"), "# meta v2\n");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    expect(await readFile(path.join(live, "agent.md"), "utf8")).toBe("# evolved\n");
  });

  it("搬来的内容与模板一致时按 seed 记——继续跟模板走（否则老安装永远拿不到新增技能）", async () => {
    const data = path.join(tmp, "data");
    // 旧安装：<dataRoot>/meta-agent 与模板逐字节相同（没被手改过）。
    await mkdir(path.join(data, "meta-agent"), { recursive: true });
    await writeFile(path.join(data, "meta-agent", "agent.md"), "# meta\n");

    await prepareDataDir(layoutAt(data), repoRoot, () => {});
    const live = path.join(data, "agents", "meta-agent");
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: live });
    expect((await git(["log", "--format=%s"])).stdout).toContain("seed meta-agent");

    // 平台发新版：模板多了一个技能 → 这份副本应当拿到（runtime-ops 就是这么丢的）。
    await mkdir(path.join(repoRoot, "meta-agent", "skills", "runtime-ops"), { recursive: true });
    await writeFile(path.join(repoRoot, "meta-agent", "skills", "runtime-ops", "SKILL.md"), "# runtime-ops\n");
    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    expect(await readFile(path.join(live, "skills", "runtime-ops", "SKILL.md"), "utf8")).toBe("# runtime-ops\n");
  });

  it("老布局（活的元智能体在数据根下）迁进 agents/，复制不删、并给它自己的 git", async () => {
    const data = path.join(tmp, "data");
    // 旧安装：活的元智能体在 <dataRoot>/meta-agent，没有自己的 .git（revision 借数据根）。
    await mkdir(path.join(data, "meta-agent", ".agent"), { recursive: true });
    await writeFile(path.join(data, "meta-agent", "agent.md"), "# evolved\n");
    await writeFile(path.join(data, "meta-agent", ".agent", "manifest.yaml"), "name: meta-agent\n", "utf8");

    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    const migrated = path.join(data, "agents", "meta-agent");
    // 搬的是**那份活的**（不是模板）——所以模板改动不会盖掉用户这边的东西。
    expect(await readFile(path.join(migrated, "agent.md"), "utf8")).toBe("# evolved\n");
    // 它现在是个正经 Agent：自己有仓库，`AgentRepository` 那套（含 fork 源必须干净）才认它。
    const repo = new AgentRepository(path.join(data, "agents"));
    expect((await repo.load("meta-agent")).revision).toMatch(/^[0-9a-f]{7,}$/);
    // 旧目录保留（平台一贯"复制、不删原件"）。
    expect(await readFile(path.join(data, "meta-agent", "agent.md"), "utf8")).toBe("# evolved\n");
  });

  it("补上已有数据根缺的 git 身份与 .gitignore（升级路径）", async () => {
    const data = path.join(tmp, "data");
    await mkdir(path.join(data, "meta-agent"), { recursive: true });
    await writeFile(path.join(data, "meta-agent", "agent.md"), "# evolved\n");
    // 模拟老版本留下的数据根：已经有 .git，但没有仓库级身份、.gitignore 只有最初那两项。
    const git = (args: string[]): Promise<{ stdout: string }> => execFileAsync("git", args, { cwd: data });
    await git(["init"]);
    await writeFile(path.join(data, ".gitignore"), "agents/\nruntime/\n", "utf8");

    await prepareDataDir(layoutAt(data), repoRoot, () => {});

    // 身份与新的忽略项都要补上——否则老安装的自进化提交继续 128 失败、缓存与日志继续可被 git add 进去。
    expect((await git(["config", "user.name"])).stdout.trim()).toBe("proto-agent");
    const ignores = await readFile(path.join(data, ".gitignore"), "utf8");
    expect(ignores).toContain("*.log");
    expect(ignores).toContain("GPUCache/");
    // 老数据根里已有的东西不动。
    expect(await readFile(path.join(data, "meta-agent", "agent.md"), "utf8")).toBe("# evolved\n");
  });

  it("开发态（数据根=检出）：种模板进 agents/，但不动检出自己的仓库", async () => {
    await writeFile(path.join(repoRoot, "tsconfig.json"), "{}\n");
    const layout: DataLayout = {
      dataRoot: repoRoot,
      agentsRoot: path.join(repoRoot, "agents"),
      runtimeRoot: path.join(repoRoot, "runtime"),
      metaAgentRoot: path.join(repoRoot, "agents", "meta-agent"),
    };
    await prepareDataDir(layout, repoRoot, () => {});
    // 仓库里的 `meta-agent/` 是模板（代码），不被动；活的那份在 `agents/` 下，和其它 Agent 一起。
    expect(await readFile(path.join(repoRoot, "meta-agent", "agent.md"), "utf8")).toBe("# meta\n");
    expect(await readFile(path.join(repoRoot, "agents", "meta-agent", "agent.md"), "utf8")).toBe("# meta\n");
    expect(await readFile(path.join(repoRoot, "agents", "demo", "agent.md"), "utf8")).toBe("# demo\n");
    // 检出不是平台建出来的数据目录：不 init 仓库、不写 git 身份、不追加忽略项。
    expect(await missing(path.join(repoRoot, ".git"))).toBe(true);
  });
});

/**
 * 没有 git 的机器（实测一台全新 Windows 10 就没有）：以前是 `spawn git ENOENT` → `exit(1)`，
 * 用户双击图标后什么都不发生。现在要求：**启动不掍，但把话说清楚**，而且下次装上 git 能自愈。
 */
describe("没有 git 的机器：降级启动，不挡启动", () => {
  /** 把 PATH 抹掉 = 找不到任何可执行文件（`git` 自然也不在）。 */
  const noGit = (home: string): NodeJS.ProcessEnv => ({ HOME: home, PATH: "" });

  it("prepareDataDir 不抛错，并报告 gitAvailable:false", async () => {
    const data = path.join(tmp, "data");
    const lines: string[] = [];
    const result = await prepareDataDir(layoutAt(data), repoRoot, (m) => lines.push(m), noGit(path.join(tmp, "home")));

    expect(result.gitAvailable).toBe(false);
    expect(lines.join("\n")).toMatch(/没有找到 git/);
    // 掍在哪里要说清楚（用户能据此决定装不装 git）。
    expect(lines.join("\n")).toMatch(/版本历史/);
  });

  it("文件照放（模板进 agents/），但不假装它是仓库；数据根不 init", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {}, noGit(path.join(tmp, "home2")));

    expect(await readFile(path.join(data, "agents", "meta-agent", "agent.md"), "utf8")).toBe("# meta\n");
    expect(await missing(path.join(data, "agents", "meta-agent", ".git", "HEAD"))).toBe(true);
    expect(await missing(path.join(data, ".git"))).toBe(true);
  });

  it("装上 git 后重启，会把没建起来的 meta-agent 仓库补上（不能永远卡在「不是仓库」）", async () => {
    const data = path.join(tmp, "data");
    await prepareDataDir(layoutAt(data), repoRoot, () => {}, noGit(path.join(tmp, "home3")));
    expect(await missing(path.join(data, "agents", "meta-agent", ".git", "HEAD"))).toBe(true);

    const lines: string[] = [];
    const result = await prepareDataDir(layoutAt(data), repoRoot, (m) => lines.push(m));

    expect(result.gitAvailable).toBe(true);
    expect(lines.join("\n")).toMatch(/补建/);
    const live = path.join(data, "agents", "meta-agent");
    expect(await readFile(path.join(live, ".git", "HEAD"), "utf8")).toContain("ref:");
    // 补建的那次提交就是"种子"那次：它没漏掉任何一次历史。
    const log = (await execFileAsync("git", ["log", "-1", "--format=%s"], { cwd: live })).stdout;
    expect(log).toContain("seed meta-agent");
  });

  it("Agent 照样能列出（revision 留空）：不允许 git 把「一个 Agent 都看不见」当成降级", async () => {
    const agentsRoot = path.join(tmp, "agents-root");
    const demo = path.join(agentsRoot, "demo");
    await mkdir(path.join(demo, ".agent"), { recursive: true });
    await writeFile(path.join(demo, "agent.md"), "# demo\n");
    await writeFile(path.join(demo, ".agent", "manifest.yaml"), "name: demo\n", "utf8");

    const degraded = new AgentRepository(agentsRoot, undefined, async () => false);
    const listed = await degraded.list();
    expect(listed.map((agent) => agent.name)).toEqual(["demo"]);
    expect(listed[0]?.revision).toBe("");

    // 有 git 时行为不变：这种"没仓库"的目录仍然是被拒的（它可能是真的坏了）。
    const strict = new AgentRepository(agentsRoot, undefined, async () => true);
    expect(await strict.list()).toEqual([]);
  });
});
