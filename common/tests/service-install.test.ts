import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(repoRoot, "common", "scripts", "install-service.mjs");

// 2026-11-01：平台此前"谁拉起来就住在谁的 cgroup 里"，部署脚本的临时单元一结束，oomd 就按那个死单元
// 的账把平台整组杀掉（两次）。收口到 protoagent.service 之后，单元文件成了部署链路的一部分——
// 它渲染错了（路径、pid 文件、PATH）就等于启动方式坏了，而这些错**不会**让任何测试变红。
// 所以这里钉住渲染结果本身。
let tmp: string;
let installDir: string;
let configHome: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "proto-install-service-"));
  installDir = path.join(tmp, "install");
  configHome = path.join(tmp, "config");
  // 安装目录只需要"能被认出来是平台安装目录"的标志物。
  await mkdir(path.join(installDir, "common", "scripts"), { recursive: true });
  await writeFile(path.join(installDir, "common", "scripts", "server.mjs"), "// stub\n", "utf8");
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

async function run(...args: string[]): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(process.execPath, [SCRIPT, ...args], { cwd: repoRoot });
  return { stdout: result.stdout, stderr: result.stderr };
}

describe("install-service.mjs 渲染单元", () => {
  it("--print：占位符全部替换，路径指向安装目录，pid 文件用 %t（不写死 uid）", async () => {
    const { stdout } = await run("--print", "--dir", installDir, "--port", "8099");
    expect(stdout).not.toMatch(/\{\{\w+\}\}/);
    expect(stdout).toContain(`WorkingDirectory=${installDir}`);
    expect(stdout).toContain(`ExecStart=${process.execPath} ${installDir}/common/scripts/server.mjs start`);
    // %t = 用户运行目录。写死 /run/user/1000 的单元换台机器（或换 uid）就是错的，而且不会报错。
    expect(stdout).toContain("PIDFile=%t/proto-agent/api.pid");
    // 注释里会提到 /run/user/<uid>，所以只看指令行
    expect(stdout).not.toMatch(/^PIDFile=\/run\/user\//m);
    expect(stdout).not.toMatch(/^Environment=XDG_RUNTIME_DIR=\/run\/user\//m);
    expect(stdout).toContain("(agent runtime + web API, 127.0.0.1:8099)");
    // 端口必须真的写进 Environment：只写在 Description 里的单元会「声明 8099、实际绑 8091」，
    // 而测试只看 Description 就会跟着绿（评审实测过这个组合）。
    expect(stdout).toContain("Environment=API_PORT=8099");
    expect(stdout).toContain("Environment=API_HOST=127.0.0.1");
  });

  it("--unit 允许带 .service 后缀，不会落成 protoagent.service.service", async () => {
    const { stdout } = await run("--print", "--dir", installDir, "--unit", "protoagent.service");
    expect(stdout).toContain(`# ---- ${path.join(os.homedir(), ".config", "systemd", "user", "protoagent.service")} ----`);
    expect(stdout).not.toContain("protoagent.service.service");
  });

  it("真的落盘：单元 + oom drop-in 都在，且可重复执行（第二次不重写）", async () => {
    const unit = path.join(configHome, "systemd", "user", "protoagent.service");
    const dropIn = path.join(configHome, "systemd", "user", "protoagent.service.d", "10-oom.conf");
    await run("--dir", installDir, "--config-home", configHome, "--no-reload", "--no-enable");
    expect(existsSync(unit)).toBe(true);
    expect(existsSync(dropIn)).toBe(true);

    const dropInText = await readFile(dropIn, "utf8");
    // 这两行是 oomd 事故的修复本体：没有它们，平台又是"第一个被砍的 cgroup"。
    expect(dropInText).toContain("ManagedOOMPreference=avoid");
    expect(dropInText).toContain("MemoryMax=10G");
    expect(dropInText).toContain("OOMPolicy=continue");

    const second = await run("--dir", installDir, "--config-home", configHome, "--no-reload", "--no-enable");
    expect(second.stdout).toContain("未变");
  }, 20000);

  it("已装单元里的 PATH 优先（部署脚本在 systemd-run 的瘦 PATH 里跑，不能把 nvm 从单元里抹掉）", async () => {
    const unit = path.join(configHome, "systemd", "user", "protoagent.service");
    await mkdir(path.dirname(unit), { recursive: true });
    await writeFile(unit, "[Service]\nEnvironment=PATH=/opt/keepme/bin:/usr/bin\n", "utf8");
    await run("--dir", installDir, "--config-home", configHome, "--no-reload", "--no-enable");
    const text = await readFile(unit, "utf8");
    expect(text).toContain("Environment=PATH=/opt/keepme/bin:/usr/bin");
  }, 20000);

  it("安装目录不对（缺 common/scripts/server.mjs）→ 非 0 退出并说清原因", async () => {
    const bogus = path.join(tmp, "not-an-install");
    await mkdir(bogus, { recursive: true });
    await expect(run("--dir", bogus, "--print")).rejects.toThrow(/不是平台安装目录/);
  }, 20000);

  // systemd 永远读 ~/.config/systemd/user（守护进程自己的路径）：拿 --config-home 指向别处却还去
  // daemon-reload / enable，改到的是“另一份”单元，看上去成功、实际改错对象。
  it("--config-home 又要求 daemon-reload/enable → 直接拒绝", async () => {
    await expect(run("--dir", installDir, "--config-home", configHome)).rejects.toThrow(/--config-home 只能用来生成/);
  }, 20000);
});
