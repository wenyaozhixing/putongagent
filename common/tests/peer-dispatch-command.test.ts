import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PeerService, type PeerServiceOptions } from "../engine/peer/service.js";
import { platform } from "../../platforms/index.js";
import { FilePeerStore } from "../engine/peer/store.js";
import type { JobDefinition } from "../engine/job/types.js";

/**
 * 派活命令的**形状**（不是内容）。
 *
 * 2026-11-10 的实锤：平台派活 191 次全部秒退，因为正文被拼进了命令行，而那条命令在 Windows 上是
 * `cmd.exe /d /s /c` 跑的——cmd 把换行当命令分隔符，也不认 POSIX 单引号。这里锁住三件事：
 *   1. 命令是一行，没有换行（cmd 的第一条死因）；
 *   2. 正文不在命令里，走 `--prompt-file`，文件里就是原文（含换行与引号）；
 *   3. 路径按平台层的规则加引号（这里是 POSIX 单引号，因为测试跑在 Linux/macOS）。
 */
function makeService(root: string, created: JobDefinition[]) {
  return new PeerService({
    store: new FilePeerStore(root),
    runtimeRoot: root,
    agents: { load: async () => ({ name: "a", root: "/tmp/agent-a", revision: "r1" }) } as unknown as PeerServiceOptions["agents"],
    sessions: {
      create: async () => ({ id: "ps1" }),
      get: async () => ({ messages: [], executionStatus: "idle" }),
      activeExecutionId: () => undefined,
    } as unknown as PeerServiceOptions["sessions"],
    runtimes: {} as PeerServiceOptions["runtimes"],
    runtimeProfile: {} as PeerServiceOptions["runtimeProfile"],
    jobStore: {
      create: async (job: JobDefinition) => {
        created.push(job);
      },
      get: async (id: string) => created.find((job) => job.id === id),
    } as unknown as PeerServiceOptions["jobStore"],
    jobState: { ensure: async () => undefined, get: async () => ({ phase: "pending" }) } as unknown as PeerServiceOptions["jobState"],
    jobWaiter: { reconcile: async () => 0 } as unknown as PeerServiceOptions["jobWaiter"],
    dispatchPath: "/opt/my tools/dispatch.mjs",
  });
}

describe("派活命令交给 shell 时会变成什么", () => {
  const roots: string[] = [];
  const services: PeerService[] = [];

  const tempRoot = async () => {
    // 目录带空格：顺手验证路径真的被加了引号。
    const root = await mkdtemp(path.join(tmpdir(), "peer dispatch "));
    roots.push(root);
    return root;
  };

  afterEach(async () => {
    for (const service of services.splice(0)) service.close();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  it("正文落盘、命令行只传路径，且始终是一行", async () => {
    const root = await tempRoot();
    const created: JobDefinition[] = [];
    const service = makeService(root, created);
    services.push(service);

    const batch = await service.createBatch({ ownerAgent: "a", ownerSessionId: "s1", title: "一批活" });
    // 正文里放上会让 `cmd` 与 POSIX shell 都炸的东西：换行、单引号、双引号。
    await service.addTask(batch.id, { title: "一步", agent: "a", goal: "第一行\n第二行 'q' \"d\"" });

    const job = created.find((item) => item.command);
    expect(job, "派活应当登记一条带命令的 job").toBeTruthy();
    const run = job!.command!.run;

    expect(run).not.toContain("\n");
    expect(run).toContain("--prompt-file");
    expect(run).not.toContain("第二行");
    // 带空格的路径必须是加引号的形式，否则 shell 会把它拆成两段。
    expect(run).toContain("'/opt/my tools/dispatch.mjs'");

    const file = run.split("--prompt-file ")[1]!.replace(/^'|'$/g, "");
    const text = await readFile(file, "utf8");
    expect(text).toContain("第二行 'q' \"d\"");
  });

  it("按平台自己的 shell 真跑一次：带空格的路径与参数原样到达", async () => {
    const root = await tempRoot();
    const created: JobDefinition[] = [];
    const dir = path.join(root, "my tools");
    await mkdir(dir, { recursive: true });
    const script = path.join(dir, "stub dispatch.mjs");
    const out = path.join(dir, "argv.json");
    // 桩脚本把收到的 argv 原样写盘——加到这一步是为了证明「拼出来的那行字，shell 读回来还是原参数」。
    await writeFile(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\n`, "utf8");
    const service = new PeerService({
      store: new FilePeerStore(root),
      runtimeRoot: root,
      agents: { load: async () => ({ name: "a", root: "/tmp/agent-a", revision: "r1" }) } as unknown as PeerServiceOptions["agents"],
      sessions: {
        create: async () => ({ id: "ps1" }),
        get: async () => ({ messages: [], executionStatus: "idle" }),
        activeExecutionId: () => undefined,
      } as unknown as PeerServiceOptions["sessions"],
      runtimes: {} as PeerServiceOptions["runtimes"],
      runtimeProfile: {} as PeerServiceOptions["runtimeProfile"],
      jobStore: {
        create: async (job: JobDefinition) => { created.push(job); },
        get: async (id: string) => created.find((job) => job.id === id),
      } as unknown as PeerServiceOptions["jobStore"],
      jobState: { ensure: async () => undefined, get: async () => ({ phase: "pending" }) } as unknown as PeerServiceOptions["jobState"],
      jobWaiter: { reconcile: async () => 0 } as unknown as PeerServiceOptions["jobWaiter"],
      dispatchPath: script,
      nodePath: process.execPath,
    });
    services.push(service);

    const batch = await service.createBatch({ ownerAgent: "a", ownerSessionId: "s1", title: "一批活" });
    await service.addTask(batch.id, { title: "一步", agent: "a", goal: "多行正文\n第二行" });
    const run = created.find((item) => item.command)!.command!.run;

    const shell = platform.shellCommand(run);
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(shell.command, shell.args, { cwd: root, env: platform.childEnv() });
      child.on("exit", (value) => resolve(value));
    });
    expect(code).toBe(0);

    const argv = JSON.parse(await readFile(out, "utf8")) as string[];
    const at = argv.indexOf("--prompt-file");
    expect(at).toBeGreaterThanOrEqual(0);
    const file = argv[at + 1]!;
    expect(file).toBe(run.split("--prompt-file ")[1]!.replace(/^'|'$/g, ""));
    expect(await readFile(file, "utf8")).toContain("第二行");
  });
});
