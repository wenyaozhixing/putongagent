import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(repoRoot, "common", "scripts", "server.mjs");

let tmp: string;
let pidFile: string;
/** 平台写 `listen.json` 的地方（数据根的 `runtime/`，与 pid 文件的 XDG_RUNTIME_DIR 不是一个目录）。 */
let listenFile: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  // 这组用例会真起 `common/scripts/server.mjs`，而它 import 的是 `dist/`（编译产物）：
  // 没构建就必错两条，报错却指向「status 没报 up」，看不出真正原因。先把话说清楚。
  if (!existsSync(path.join(repoRoot, "dist", "common", "server", "main.js"))) {
    throw new Error("这组用例需要先构建：跑 `npm run build`（或 `npm run serve`）再跑测试");
  }
  tmp = await mkdtemp(path.join(os.tmpdir(), "proto-server-script-"));
  const runtimeRoot = path.join(tmp, "run", "proto-agent");
  await mkdir(runtimeRoot, { recursive: true });
  await mkdir(path.join(tmp, "runtime"), { recursive: true });
  pidFile = path.join(runtimeRoot, "api.pid");
  listenFile = path.join(tmp, "runtime", "listen.json");
  // 全部落进 tmp：不碰真实 pid 文件；端口挑一个不会有人的，免得 status 探到真的平台。
  // `PROTO_AGENT_HOME` 必须给：否则脚本从源码检出的 ROOT 解析数据根，`listen.json` 会读到真实
  // 仓库的 `runtime/` 里 —— 测试之间的状态互相串，而且会在仓库里留下文件。
  env = {
    ...process.env,
    PROTO_AGENT_HOME: tmp,
    XDG_RUNTIME_DIR: path.join(tmp, "run"),
    XDG_STATE_HOME: path.join(tmp, "state"),
    API_PORT: "65500",
  };
});
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

/** 一个确定已经不在的 pid：起个进程等它退出，拿它的 pid。 */
async function deadPid(): Promise<number> {
  const child = execFile(process.execPath, ["-e", "process.exit(0)"]);
  const pid = child.pid as number;
  await new Promise((resolve) => child.once("exit", resolve));
  return pid;
}

async function run(...args: string[]): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(process.execPath, [SCRIPT, ...args], { env, cwd: tmp });
  return { stdout: result.stdout, stderr: result.stderr };
}

/** 跑一条预期会失败的子命令，拿退出码与 stderr（不抛异常）。 */
async function runFailure(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, [SCRIPT, ...args], { env, cwd: tmp });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

async function exitCodeOf(...args: string[]): Promise<number> {
  return (await runFailure(...args)).code;
}

/**
 * 起一个独立的进程（自成进程组，killTree 才带得动）并返回 pid。
 * 默认在 argv 尾巴上挂一个 `common/scripts/server.mjs`：`stop` 会先查 `/proc/<pid>/cmdline` 认正身
 * （按参数尾巴比，不按“命令行里出现过路径”），不带这个标记的进程会被当成「pid 复用/残留记录」而不动它。
 * 要造“外来进程”就传 ours=false。
 */
function livePid(source: string, { ours = true, extraArgv = [] as string[] } = {}): number {
  const argv = ["-e", source, ...(ours ? ["common/scripts/server.mjs"] : []), ...extraArgv];
  const child = spawn(process.execPath, argv, { detached: true, stdio: "ignore" });
  child.unref();
  return child.pid as number;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function reap(pid: number): Promise<void> {
  try { process.kill(pid, "SIGKILL"); } catch { /* 已经退了 */ }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

// 2026-11-01 事故：`isRunning` 被写成 async，四处调用漏 `await` → Promise 恒为真 →
// 陈旧 pid 文件让 `start` 以为「已在运行」直接返回（端口无人监听），`status` 把死 pid 报成 up，
// `stop` 对死 pid 发信号。这里钉住「死 pid 必须被认出是死的」。
describe("server.mjs 对陈旧 pid 文件的判断", () => {
  it("status：pid 文件里是死 pid → stopped，不是 up", async () => {
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    const { stdout } = await run("status");
    expect(stdout).toContain("stopped");
    expect(stdout).not.toContain("up");
  });

  it("stop：pid 文件里是死 pid → not running，并清掉陈旧 pid 文件", async () => {
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    const { stdout } = await run("stop");
    expect(stdout).toContain("not running");
    expect(existsSync(pidFile)).toBe(false);
  });
});

// 旧写法「发完 SIGTERM 立刻删 pid 文件」有个真实的空隙：进程要几十毫秒才退完，此时紧跟着的 `start`
// 读不到 pid → 判定没在跑 → 再拉一个实例抢同一个端口。stop 必须「先等它死，再清账」。
describe("server.mjs stop 的先后顺序", () => {
  it("进程收到 SIGTERM 要 400ms 才退 → 返回时它已经不在，pid 文件也清了", async () => {
    // 故意让退出慢一点：旧写法（发完信号立刻 rm pid 文件就返回）在这条上会露馅 ——
    // 它返回时进程还活着，而 pid 文件已经被删了。
    const pid = livePid("process.on('SIGTERM', () => setTimeout(() => process.exit(0), 400)); setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain(`stopped (pid ${pid})`);
      expect(alive(pid)).toBe(false);
      expect(existsSync(pidFile)).toBe(false);
    } finally { await reap(pid); }
  }, 20000);

  it("进程不理 SIGTERM → 保留 pid 文件并以非 0 退出码报警，不谎报已停", async () => {
    const pid = livePid("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    env = { ...env, PROTO_AGENT_STOP_WAIT_MS: "600" };
    try {
      // 停机没做到就是没做到：退出码必须失败，否则部署脚本会接着装（见 install-and-restart.sh 的 dv_stop）
      const code = await exitCodeOf("stop");
      expect(code).toBe(1);
      // 进程还活着 → pid 文件必须留着，否则下一次 start 会再拉一个实例
      expect(existsSync(pidFile)).toBe(true);
      expect(alive(pid)).toBe(true);
    } finally { await reap(pid); }
  }, 20000);
});

// 「端口上有人应答」不等于「这是我刚起的那个实例」。旧写法里 start 与 waitForReady 都只看端口，
// 于是：旧实例停不掉 → 新实例 EADDRINUSE 秒退 → 旧实例的 200 被当成本次启动成功。
describe("server.mjs start 对「别人占着端口」的处理", () => {
  it("pid 文件里的进程活着但端口没人应答 → 拒绝启动（exit≠0）", async () => {
    const pid = livePid("setTimeout(() => {}, 120000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    try {
      const result = await runFailure("start");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("没有应答");
      expect(result.stdout).not.toContain("already running");
    } finally { await reap(pid); }
  }, 20000);

  it("端口上是个本平台孤儿（/api/health 正身）→ 拒绝再起一个，并指路 stop", async () => {
    const port = Number(env.API_PORT);
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true, pid: 424242, port } }));
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const result = await runFailure("start");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("孤儿实例");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20000);

  // 评审发现：这条分支原来让人「先跑 stop」，但 stop 只停本平台（按 /api/health 验明正身），
  // 对别的服务什么都不做 —— 报错→照做→再报错，永远起不来。必须说清是「别人占着端口」。
  it("端口被非平台服务占着 → 拒绕，且不再指向做不到的 stop", async () => {
    // 故意的：对 /api/health 回 404（真实世界的 dev server 就是这样）。判端口占用必须靠 TCP，
    // 靠"请求 /api/health 是不是 200"会把它读成"端口空着"，然后报一句对不上因果的"未就绪"。
    const server = createServer((_req, res) => { res.writeHead(404, { "content-type": "text/plain" }); res.end("not me"); });
    await new Promise<void>((resolve) => server.listen(Number(env.API_PORT), "127.0.0.1", resolve));
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const result = await runFailure("start");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("非平台的服务占着");
      expect(result.stderr).not.toContain("孤儿实例");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20000);
});

// 看门狗自己有 3s 兜底退出：平台卡住没死时看门狗先走了，pid 文件指向一个已死的 pid，
// 而端口上还有平台在应答 —— 旧写法会报「已停」并删掉 pid 文件，结果是既停不掉也起不来。
describe("server.mjs stop 对孤儿平台（pid 文件失效、端口仍在应答）", () => {
  it("pid 文件里是死 pid、但 :PORT 上有个平台在应答 → 直接停掉它，并清掉 pid 文件", async () => {
    const port = Number(env.API_PORT);
    const pid = livePid(`require("http").createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: ${port} } })); }).listen(${port}, "127.0.0.1");`);
    // 等它真的能应答
    const deadline = Date.now() + 10000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); up = r.ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(up).toBe(true);
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain("孤儿");
      expect(alive(pid)).toBe(false);
      expect(existsSync(pidFile)).toBe(false);
    } finally { await reap(pid); }
  }, 30000);

  // 2026-11-01 事故本体：pid 文件失效时，旧 `stop` 只杀 /api/health 报的那个本体，**看门狗活着**，
  // 于是它立刻把本体拉起来。一次 stop 变成一次重启，谁反复调用就是重启风暴（当晚 50 分钟 60+ 次）。
  // 所以：「本体有看门狗」时，停机账上必须把看门狗也算进去。
  it("本体旁边有看门狗（pid 文件失效）→ 连看门狗一起停，不留个把它再拉起来的", async () => {
    const port = Number(env.API_PORT);
    const bodySource = `require("http").createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: ${port} } })); }).listen(${port}, "127.0.0.1");`;
    const dogSource = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(bodySource)}, "dist/common/server/main.js"], { stdio: "ignore" }); setInterval(() => {}, 1000);`;
    const dog = livePid(dogSource, { extraArgv: ["supervise"] });
    let body: number | undefined;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !body) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        const json = (await response.json()) as { data?: { pid?: number } };
        if (response.ok && json.data?.pid) body = json.data.pid;
      } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(body).toBeTruthy();
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain("孤儿");
      expect(stdout).toContain("看门狗");
      expect(alive(body as number)).toBe(false); // 本体停了
      expect(alive(dog)).toBe(false);            // 看门狗也停了（否则它会把它拉回来）
    } finally { await reap(body as number); await reap(dog); }
  }, 30000);

  // 评审实测：旧写法对「端口上任何返回 200 且 JSON 里有 pid 的东西」都会发 SIGTERM 并 kill(-pid)。
  // 一条 `./start.sh stop` 就能把别人的 dev server 整组带走。stop 必须先验明正身（/api/health 特征）。
  it("端口上是别的 JSON 服务（没有 /api/health 特征）→ 不发信号、不误杀", async () => {
    const port = Number(env.API_PORT);
    const pid = livePid(`require("http").createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, pid: process.pid })); }).listen(${port}, "127.0.0.1");`);
    const deadline = Date.now() + 10000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); up = r.ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(up).toBe(true);
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain("not running");
      expect(alive(pid)).toBe(true); // 别人的进程必须还活着
    } finally { await reap(pid); }
  }, 30000);
});

// 两边评审都指出同一个漏洞：看门狗自己有 3s 兜底退出，而平台可能在 SIGTERM 后迟迟不退。
// 只等 pid 文件里的看门狗，就会在平台还占着端口时报「已停」（连退出码都是 0）——
// 紧接着 start 撞上硬闸、restart 也中止：没人能停也没人能起。
describe("server.mjs stop 的停机账要连平台本体一起算", () => {
  it("看门狗退了、平台还在应答 → 报失败（exit≠0），不谎报 stopped", async () => {
    const port = Number(env.API_PORT);
    const api = livePid(`require("http").createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: ${port} } })); }).listen(${port}, "127.0.0.1"); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    const deadline = Date.now() + 10000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); up = r.ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(up).toBe(true);
    // 看门狗：收到 SIGTERM 就立刻走（真实看门狗 3s 后再兜底走，效果一样）
    const dog = livePid("process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${dog}\n`, "utf8");
    env = { ...env, PROTO_AGENT_STOP_WAIT_MS: "800" };
    try {
      const result = await runFailure("stop");
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("stopped (pid");
      expect(alive(api)).toBe(true);   // 平台确实还活着（这就是不许报 stopped 的理由）
      expect(existsSync(pidFile)).toBe(true); // 且账还在：下一次 stop 能接着停
    } finally { await reap(api); await reap(dog); }
  }, 30000);
});

// 两边评审都指出的同一条：`healthInfo()` 的正身鉴定只保护「按端口找到的进程」，
// 而「pid 文件里的陈年 pid 被复用」这条路径当时没有任何校验 —— 一条 `stop` 就能把别人的
// 整个进程组带走（`killTree` 先 `kill(-pid)`），还打印 stopped、退出码 0。
describe("server.mjs stop/status 对 pid 文件的正身鉴定", () => {
  it("pid 文件里是活的外来进程（cmdline 不是本平台）→ 不发信号、进程活着、只清记录", async () => {
    const stranger = livePid("setInterval(() => {}, 1000)", { ours: false });
    await writeFile(pidFile, `${stranger}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain("不是本平台进程");
      expect(alive(stranger)).toBe(true);
      expect(existsSync(pidFile)).toBe(false);
    } finally { await reap(stranger); }
  }, 30000);

  it("status：pid 文件失效但端口上有本平台在应答 → 报 up 并说明是孤儿", async () => {
    const port = Number(env.API_PORT);
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port } }));
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const { stdout } = await run("status");
      expect(stdout).toContain("up");
      expect(stdout).toContain("孤儿");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20000);

  // 单元里的 Environment=API_PORT= 与当前 shell 的 API_PORT 可能不一致：只看配置端口会对
  // 活着的平台报 down / not running（并把 pid 文件删掉），平台还在跑而账已经结了。
  it("status：平台在 listen.json 记录的端口上 → 报 up 且端口是真实端口，不是 API_PORT", async () => {
    const real = Number(env.API_PORT) + 1;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: real } }));
    });
    await new Promise<void>((resolve) => server.listen(real, "127.0.0.1", resolve));
    await writeFile(listenFile, JSON.stringify({ port: real }), "utf8");
    try {
      const { stdout } = await run("status");
      expect(stdout).toContain("up");
      expect(stdout).toContain(`port ${real}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20000);

  // 端口信息的来源不能只有 listen.json 一只文件：`start` 会把它删掉重写，它也可能丢。
  // 旁路身份记录里写了上次的端口，缺了 listen.json 也要能认出活着的实例（否则 status 报 down）。
  it("status：只有旁路身份记录里的端口、没有 listen.json → 仍报 up 且端口真实", async () => {
    const real = Number(env.API_PORT) + 1;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: real } }));
    });
    await new Promise<void>((resolve) => server.listen(real, "127.0.0.1", resolve));
    const pid = livePid("setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    await writeFile(`${pidFile}.meta`, `${JSON.stringify({ pid, port: real })}\n`, "utf8");
    try {
      const { stdout } = await run("status");
      expect(stdout).toContain("up");
      expect(stdout).toContain(`port ${real}`);
    } finally {
      await reap(pid);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20000);

  // 旧判据是“命令行里出现过仓库路径就算本平台”：`node build.js <root>` 也会命中，
  // 而 stop 对它发的是**整组** kill（`./start.sh stop` 就能把别人的构建脚本整组带走）。
  it("pid 文件里的进程命令行只‘含仓库路径’（不是本平台）→ 不发信号", async () => {
    const stranger = livePid("setInterval(() => {}, 1000)", { ours: false, extraArgv: [repoRoot] });
    await writeFile(pidFile, `${stranger}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain("不是本平台进程");
      expect(alive(stranger)).toBe(true);
    } finally { await reap(stranger); }
  }, 30000);

  // pid 数字不是身份：陈旧 pid 文件 + 号码被复用时，命令行很可能就是本平台（另一个实例）。
  // 旁路记录里的启动时间对不上，就不能发信号（`kill(-pid)` 会连坐整个进程组）。
  it("旁路身份记录里的启动时间对不上（pid 被复用）→ 不发信号，只当作陈旧记录", async () => {
    const pid = livePid("setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    await writeFile(`${pidFile}.meta`, `${JSON.stringify({ pid, startTime: "999999999", port: 65500 })}\n`, "utf8");
    try {
      const { stdout } = await run("stop");
      expect(stdout).toContain("不是本平台进程");
      expect(alive(pid)).toBe(true);
      expect(existsSync(`${pidFile}.meta`)).toBe(false);
    } finally { await reap(pid); }
  }, 30000);

  it("stop 成功后旁路身份记录一并清掉（不留半条账）", async () => {    const pid = livePid("setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    try {
      await run("stop");
      expect(existsSync(pidFile)).toBe(false);
      expect(existsSync(`${pidFile}.meta`)).toBe(false);
    } finally { await reap(pid); }
  }, 30000);

  // pid 文件是所有端口共用的（systemd `PIDFile=` 要读）。`PORT=8093` 起第二个实例时，旧文案说
  // “启动卡死”——把人引到错的排查方向（平台好得很，就在 8091 上）。
  it("pid 文件里的本平台进程其实在另一个端口上跑 → 说清是 pid 文件共用，不是卡死", async () => {
    const otherPort = Number(env.API_PORT) + 1;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: otherPort } }));
    });
    await new Promise<void>((resolve) => server.listen(otherPort, "127.0.0.1", resolve));
    const pid = livePid("setInterval(() => {}, 1000)");
    await writeFile(pidFile, `${pid}\n`, "utf8");
    await writeFile(listenFile, JSON.stringify({ port: otherPort }), "utf8");
    try {
      const result = await runFailure("start");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`已经在 :${otherPort} 上运行`);
      expect(result.stderr).toContain("同一份数据根不支持第二个实例");
      expect(result.stderr).not.toContain("启动卡死");
    } finally {
      await reap(pid);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30000);
});

// `/api/health` 的字段是任何服务都能伪造的，而 stop 发的是**整组**信号（kill(-pid)）。
// 自称平台、实际不是（端口被顶替 / 冒名）时宁可不杀：报 1 让部署停下来，人去看端口上是啥。
describe("server.mjs stop 对自称平台的冒充者", () => {
  it("健康检查形状对、但进程不是本平台 → 不发信号，exit≠0，也不谎报 stopped", async () => {
    const port = Number(env.API_PORT);
    const impostor = livePid(`require("http").createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: ${port} } })); }).listen(${port}, "127.0.0.1"); setInterval(() => {}, 1000);`, { ours: false });
    const deadline = Date.now() + 10000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); up = r.ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(up).toBe(true);
    await writeFile(pidFile, `${await deadPid()}\n`, "utf8");
    try {
      const result = await runFailure("stop");
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("stopped (pid");
      expect(result.stderr).toContain("不是本平台");
      expect(alive(impostor)).toBe(true);
    } finally { await reap(impostor); }
  }, 30000);
});

// 上一轮评审：pid 文件里的号被复用时，`already running` 会报一个**错的 pid** ——
// 人照着 kill，systemd 按 PIDFile 认领。端口上确实有平台时，得按 /api/health 报的 pid 说。
describe("server.mjs start 的 already running 文案", () => {
  it("pid 文件指向无关活进程、端口上有本平台 → 报实际 pid 并告警，exit 0", async () => {
    const port = Number(env.API_PORT);
    const stranger = livePid("setInterval(() => {}, 1000)", { ours: false });
    const api = livePid(`require("http").createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: { ok: true, pid: process.pid, port: ${port} } })); }).listen(${port}, "127.0.0.1");`);
    const deadline = Date.now() + 10000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); up = r.ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(up).toBe(true);
    await writeFile(pidFile, `${stranger}\n`, "utf8");
    try {
      const { stdout } = await run("start");
      expect(stdout).toContain(`already running (pid ${api})`);
      expect(stdout).toContain(`pid 文件里的 ${stranger} 不是本平台进程`);
      expect(alive(stranger)).toBe(true);
    } finally { await reap(stranger); await reap(api); }
  }, 30000);
});

// restart = stop → 等旧实例真退出 → start。旧实例停不掉时必须停下，不能再拉一个新的抢端口。
describe("server.mjs restart", () => {
  it("旧实例停不掉 → 中止（exit≠0），不拉第二个实例", async () => {
    const port = Number(env.API_PORT);
    const pid = livePid(`require("http").createServer((req, res) => { res.writeHead(200); res.end('{"ok":true}'); }).listen(${port}, "127.0.0.1"); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`);
    const deadline = Date.now() + 10000;
    let up = false;
    while (Date.now() < deadline && !up) {
      try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); up = r.ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    expect(up).toBe(true);
    await writeFile(pidFile, `${pid}\n`, "utf8");
    env = { ...env, PROTO_AGENT_STOP_WAIT_MS: "600" };
    try {
      const result = await runFailure("restart");
      expect(result.code).toBe(1);
      expect(result.stderr + result.stdout).toContain("restart 中止");
      expect(alive(pid)).toBe(true);
    } finally { await reap(pid); }
  }, 30000);

  // pid 文件里的号可能是复用/残留（与平台无关的活进程）。旧写法对它 `waitForExit` 会白等到超时，
  // 报出一句「旧实例没停掉」——把一次本来正常的 restart 说成失败，还耽误 15s。
  it("pid 文件里是无关活进程 → 不等它、不谎称旧实例没停掉", async () => {
    const port = Number(env.API_PORT);
    const stranger = livePid("setInterval(() => {}, 1000)", { ours: false });
    await writeFile(pidFile, `${stranger}\n`, "utf8");
    // 端口上放一个非平台服务，让 start 走「别人占着端口」这条快路径（不必真起平台/构建）。
    const server = createServer((_req, res) => { res.writeHead(404); res.end("not me"); });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      const started = Date.now();
      const result = await runFailure("restart");
      const elapsed = Date.now() - started;
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("非平台的服务占着");
      expect(result.stderr).not.toContain("旧实例在超时内没停掉");
      expect(result.stderr).not.toContain("没能停掉");
      // 无关进程不能被误杀
      expect(alive(stranger)).toBe(true);
      // 旧写法要等满 STOP_WAIT_MS（15s）才走到 start，这里必须在远小于该值的时间内结束。
      expect(elapsed).toBeLessThan(10000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await reap(stranger);
    }
  }, 30000);
});
