#!/usr/bin/env node
// 平台启停脚本（跨平台）：node common/scripts/server.mjs {start|stop|restart|status}
//
// 语义与旧的 server.sh 一致：content-fingerprint 判断依赖新鲜度、构建、按 pidfile 启停、
// 就绪后再报 URL。差别是它用 Node 写成，Windows 上跑得起来（16 §12.6 B4）。
//
// `start` 默认起一个**看门狗**（本文件的 `supervise` 子命令）再由它起平台：平台意外退出就按
// 退避重启，`stop` 停看门狗、看门狗转停平台且不再拉起。PID 文件里是看门狗的 pid。要看平台在
// 崩溃时**不再**被拉起（排查用），设 `PROTO_AGENT_WATCHDOG=0`——那就退回直接起平台。
import { spawnSync } from "node:child_process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..", "..");
const ENTRY = path.join(ROOT, "dist", "common", "server", "main.js");
// 看门狗默认开启；`PROTO_AGENT_WATCHDOG=0` 退回直接起平台（排查崩溃原因时用：不再被自动拉起）。
const WATCHDOG = process.env.PROTO_AGENT_WATCHDOG?.trim() !== "0";
const HOST = process.env.API_HOST?.trim() || "127.0.0.1";
// 监听地址是通配时，探测/请求必须落到回环上：`http://0.0.0.0:8091/` 不是可用的目标地址
// （fetch 在部分 Node 版本上直接 ECONNREFUSED，于是 status 报 down、start 以为端口空着）。
const PROBE_HOST = HOST === "0.0.0.0" || HOST === "::" || HOST === "[::]" ? "127.0.0.1" : HOST;
const PORT = Number(process.env.API_PORT ?? 8091);

// 发行版（payload 里没有 tsconfig.json）产物已编译好：不构建、不查依赖指纹。
const PACKAGED = !existsSync(path.join(ROOT, "tsconfig.json"));

// XDG 落点（17 §四）：pid/锁 → $XDG_RUNTIME_DIR（登出即清），日志 → $XDG_STATE_HOME（留得住）。
// 两者都可能缺（容器 / cron）——各自退回 state 目录，保证永远有地方写。
const STATE_ROOT = path.join(process.env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state"), "proto-agent");
const RUNTIME_ROOT = process.env.XDG_RUNTIME_DIR?.trim() ? path.join(process.env.XDG_RUNTIME_DIR.trim(), "proto-agent") : STATE_ROOT;
const PID_FILE = path.join(RUNTIME_ROOT, "api.pid");
// pid 旁边再记一份「身份」：pid 数字本身不是身份（会被复用）。systemd 的 `PIDFile=` 只认纯数字，
// 所以身份放旁路文件，pid 文件本身保持 `"<pid>\n"` 不变（部署脚本、`tr -dc 0-9` 都按这个格式读）。
const PID_META_FILE = `${PID_FILE}.meta`;
const LOG_FILE = path.join(STATE_ROOT, "logs", "api.log");
// stop 等进程退出的上限（测试可压短）。非数字/非正数一律回落到 15s——写成 NaN 会让下面的
// 超时判断恒假，stop 死循环、部署脚本无限期挂住（评审实测：`PROTO_AGENT_STOP_WAIT_MS=abc` → 卡死）。
const STOP_WAIT_RAW = Number(process.env.PROTO_AGENT_STOP_WAIT_MS ?? 15000);
const STOP_WAIT_MS = Number.isFinite(STOP_WAIT_RAW) && STOP_WAIT_RAW > 0 ? STOP_WAIT_RAW : 15000;

const command = process.argv[2] ?? "start";

function fail(message) {
  // stdout/stderr 可能被调用方丢进 /dev/null（发行版 `dv_start` 就是这样）：结论必须同时落到
  // 平台日志里，否则「启动失败」在盘上查不到任何证据。
  try { appendFileSync(LOG_FILE, `${message}\n`); } catch { /* 日志不是必需品 */ }
  console.error(message);
  process.exit(1);
}

/**
 * 看门狗自己的日志行。
 *
 * 为什么不用现成的 stdout 重定向（`start` 把子进程的 stdout 指到 api.log）：`rotateLog` 是**改名**，
 * 看门狗手里那个 fd 不会跟着走。实测证据：所有 `[watchdog]` 行都落在被轮转走的 api.log.1 里，
 * 当前 api.log 一行都没有；再轮转两次，它就写进一个已被删除的文件，重启风暴的全部证据都会消失。
 * 所以每行都带时间戳、走一次 append（永远写到「现在」的 api.log），同时打到 stdout
 * （由 systemd 拉时进 journal —— 这是 systemd 侧唯一看得见重启的地方）。
 */
function logLine(message) {
  const stamp = new Date().toISOString();
  const line = /^\[[a-z]+\]\s/.test(message) ? message.replace(/^(\[[a-z]+\])\s+/, `$1 ${stamp} `) : `[api] ${stamp} ${message}`;
  try { appendFileSync(LOG_FILE, `${line}\n`); } catch { /* 日志不是必需品 */ }
  console.log(line);
}

function depsFingerprint(dir) {
  // 与 install.sh 的 bash 版逐字节一致：文件之间夹一个 NUL，末尾不加。
  const hash = createHash("sha256");
  ["package.json", "package-lock.json"].forEach((file, index) => {
    if (index > 0) hash.update("\0");
    try { hash.update(readFileSync(path.join(dir, file))); } catch { /* 缺文件就当空 */ }
  });
  return hash.digest("hex");
}

function depsStale(dir) {
  if (!existsSync(path.join(dir, "node_modules"))) return true;
  const stampFile = path.join(dir, "node_modules", ".deps-fingerprint");
  if (!existsSync(stampFile)) return true;
  return readFileSync(stampFile, "utf8").trim() !== depsFingerprint(dir);
}

function ensureReady() {
  if (PACKAGED) return; // 发行版：产物已编译好，跳过构建与依赖检查
  // 只做构建与新鲜度检查，不装依赖（装依赖归 install.sh / install.mjs）。
  for (const dir of [ROOT, path.join(ROOT, "common", "ui")]) {
    if (depsStale(dir)) {
      fail(`依赖缺失或已过期: ${dir}\n  先跑 common/scripts/install.sh 再启动`);
    }
  }
  console.log("Building (tsc + vite)...");
  const build = spawnSync("npm run build", { cwd: ROOT, stdio: "inherit", shell: true });
  if (build.status !== 0) fail("构建失败");
}

async function loadPlatformLayer() {
  const platformMod = await import(pathToFileURL(path.join(ROOT, "dist", "platforms", "index.js")).href);
  const layoutMod = await import(pathToFileURL(path.join(ROOT, "dist", "common", "server", "data-home.js")).href);
  return { platform: platformMod.platform, layout: layoutMod.resolveDataLayout(process.env, ROOT) };
}

function readPid() {
  if (!existsSync(PID_FILE)) return undefined;
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

/** pid 文件旁边那份身份记录：pid + 启动时间 + 端口 + 安装目录。 */
function readPidMeta() {
  try {
    const meta = JSON.parse(readFileSync(PID_META_FILE, "utf8"));
    return meta && typeof meta.pid === "number" ? meta : undefined;
  } catch { return undefined; }
}

/** 写 pid 文件，并在旁路文件里记住「这个 pid 当时是哪个进程」。pid 文件格式保持纯数字。 */
function writePidFile(pid) {
  writeFileSync(PID_FILE, `${pid}\n`, "utf8");
  try {
    // 端口与安装目录沿用同一 pid 已记过的值：`stop` 超时后会把还活着的 pid 写回文件，
    // 那时本进程的 PORT/ROOT 可能和实例的实际值不同（例如从源码检出停 -dev），覆盖会毁掉身份记录。
    const previous = readPidMeta();
    const same = previous !== undefined && previous.pid === pid;
    writeFileSync(PID_META_FILE, `${JSON.stringify({
      pid,
      startTime: startTimeOf(pid),
      port: same && typeof previous.port === "number" ? previous.port : PORT,
      root: same && typeof previous.root === "string" ? previous.root : ROOT,
    })}\n`, "utf8");
  } catch { /* 身份记录写不了不影响启动：identity 会退化成 cmdline 校验 */ }
}

/** 清掉 pid 记录（含旁路身份）：两者必须同生同灭，留一半就是下一个人误判的理由。 */
function clearPidFile() {
  rmSync(PID_FILE, { force: true });
  rmSync(PID_META_FILE, { force: true });
}

// 同步的：`process.kill(pid, 0)` 本身就是同步的。别把它写成 async —— 一旦是 async，任何漏了 `await`
// 的调用点拿到的是 Promise（恒为真），`start` 会以为「已在运行」直接返回、什么都不起，`status` 会把
// 死 pid 报成 up，`stop` 会对死 pid 发信号（2026-11-01 事故：陈旧 pid 文件 + 恒真判断 = 启动被短路）。
/** 本体进程的父进程若是本平台的看门狗（`server.mjs supervise`），返回看门狗 pid。
 *
 * 为什么非要有这一步：pid 文件失效（被清、指向死 pid、或从另一份环境跑 stop）时，停机只能按
 * /api/health 找到**本体**。只杀本体不杀它爸，看门狗会立刻把本体拉起来——用户看到的是「怎么不停重启」。
 * 2026-11-01 那次 50 分钟 60+ 次重启就是这么来的：本体一次次优雅退出（exit 0），看门狗一次次拉起。
 */
function supervisorOf(pid) {
  if (process.platform !== "linux" || !pid) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // /proc/<pid>/stat 第 4 个字段是 ppid；comm 里可能有空格和括号，所以从最后一个 `)` 之后切。
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!ppid || ppid <= 1 || !isRunning(ppid)) return undefined;
    const args = readFileSync(`/proc/${ppid}/cmdline`, "utf8").split("\0").filter(Boolean);
    const isWatchdog = args.includes("supervise")
      && args.some((arg) => /(?:^|\/)common\/scripts\/server\.mjs$/.test(arg));
    return isWatchdog ? ppid : undefined;
  } catch {
    return undefined; // 读不到就别猜：宁可少杀一个，也不要杀错
  }
}

function isRunning(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    // EPERM = 进程活着、只是不归我管（别的用户）。报成“死了”会让 status 说谎、让 stop 谎报 stopped。
    return error?.code === "EPERM";
  }
}

/**
 * 这个 pid 的命令行看起来是不是本平台（看门狗 `server.mjs supervise` 或平台本体 `main.js`）。
 *
 * 判据必须按**参数**精确比对，不能“命令行里出现过仓库路径就算”：`node build.js /path/to/root`
 * 之类也会命中，而 `stop` 对它发的是**整组** kill（`kill(-pid)`），一条 `./start.sh stop` 就能把
 * 别人的构建脚本整组带走。
 */
function cmdlineIsOurs(pid) {
  if (process.platform !== "linux") return true; // 没有 /proc 可查，退化为“活着就算”
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    // 按参数尾巴比：`common/scripts/server.mjs`（看门狗）或 `dist/common/server/main.js`（平台本体）。
    // 不要求 SELF 完全相等：repo 源码检出与 -dev 发行包共用同一个 pid 文件与数据根，从另一个落点
    // 跑 stop 也得能停掉它；但 `node build.js /path/to/root` 这种只“里面出现过路径”的不算。
    return args.some((arg) => /(?:^|\/)(?:common\/scripts\/server\.mjs|dist\/common\/server\/main\.js)$/.test(arg));
  } catch {
    return false; // 读不到就不动它：宁可不杀，也不要杀错
  }
}

/**
 * 端口上那条账（/api/health 报的 pid）是不是本平台的进程。
 * `healthInfo` 只能校字段形状——任何服务都能返回 `{ok,pid,port}`，而 `killOne` 发的是整组信号。
 */
function looksLikeOurProcess(pid) {
  return cmdlineIsOurs(pid);
}

/**
 * pid 文件里这个 pid 还是不是**本平台自己的**进程。
 * 为什么非要这一步：`process.kill(-pid)` 先打整个进程组，而 pid 会被复用、pid 文件落在 state 目录时
 * 还能跨重启存活（看门狗被 SIGKILL/oomd 整组杀掉、文件没来得及清）。
 *
 * 判据按强度递减：① 旁路记录里的启动时间与实际一致（pid 被复用必然对不上，这是最强的一条）；
 * ② 没有旁路记录（老版本写的、或旁路文件丢了）时退回 cmdline 参数精确比对。
 * 都对不上就当陈旧记录：只删文件、不发信号。
 */
function looksLikeOurs(pid) {
  if (!isRunning(pid)) return false;
  const actual = startTimeOf(pid);
  const meta = readPidMeta();
  if (meta && meta.pid === pid && meta.startTime && actual) return meta.startTime === actual;
  return cmdlineIsOurs(pid);
}

/** Wait until a stopped pid is really gone, so `start` does not race the old process for the port. */
async function waitForExit(pid, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

/** 自己与另一个进程是不是同一个 cgroup（Linux cgroup v2）。读不到就当作“同一个”，不因此拦启动。 */
function sameCgroup(pid) {
  if (process.platform !== "linux") return true;
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8") === readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return true;
  }
}

/**
 * 起在「别人的盒子」里是会真出事的：dsh 每条命令一个 transient scope，会话回收时 `systemctl --user
 * kill <scope>` 会把平台一起带走；部署脚本那个 proto-agent-reinstall-* 单元停了之后平台还挂在它的
 * cgroup 里，systemd-oomd 就按那个死单元的账杀它（2026-11-01 两次）。
 * 这里不改行为（改归属得靠 systemd unit），只在启动时把实情写清楚，别让下一次再靠猜。
 */
function warnIfForeignCgroup() {
  if (process.platform !== "linux") return;
  let cgroup = "";
  try { cgroup = readFileSync("/proc/self/cgroup", "utf8"); } catch { return; }
  // cgroup v2 是 `0::<路径>`；v1/hybrid 下同一 URL 也有路径，取不出来就不告警。
  const path_ = cgroup.trim().split("\n").map((line) => line.slice(line.indexOf("::") + 2)).filter(Boolean).join(",");
  const unitName = process.env.PROTO_AGENT_UNIT_NAME?.trim() || "protoagent.service";
  if (!path_ || path_.endsWith(`/${unitName}`)) return;
  if (!/\.scope|\.service/.test(path_)) return; // 系统会话/终端（session-N.scope）同样会随登录退出而回收，一样要提
  const warning = `[api] warn: 平台将住在 ${path_} 里 —— 该 cgroup 被回收时平台会一起死；`
    + `建议用 systemctl --user start ${process.env.PROTO_AGENT_UNIT_NAME?.trim() || "protoagent.service"} 启动`;
  console.warn(warning);
  try { appendFileSync(LOG_FILE, `${warning}\n`); } catch { /* 日志不是必需品 */ }
}

/**
 * 端口上有没有人在听。
 * 必须用 TCP 连接判，不能请求 `/api/health` 看是不是 200：别人家的服务对 `/api/health` 多半回 404
 * （`response.ok === false`），于是「端口被占」被读成「端口空着」—— 接着照常 spawn，子进程 EADDRINUSE
 * 秒退，最后只报一句「未在超时内就绪」，看不出真正原因。
 */
function portAnswers(port) {
  if (!(port > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect({ port, host: PROBE_HOST, timeout: 800 });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/**
 * 端口上应答的是不是**本平台**。
 *
 * 这里必须校验身份，不能只看 HTTP 200：`stop` 会按这个结果去 SIGTERM 一个进程组。端口上是个随便的
 * JSON 服务（dev server、dashboard、mock，都常带 `pid` 字段）时，凭 200 就发信号等于随手杀掉别人的进程
 * （2026-11-01 评审实测：一个返回 `{ok:true,pid}` 的外部服务被 `stop` 整组带走）。
 * `/api/health` 的特征是 `{data:{ok:true,pid:<number>,port,buildId}}`。
 */
async function healthInfo(port) {
  if (!(port > 0)) return undefined;
  try {
    const response = await fetch(`http://${PROBE_HOST}:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return undefined;
    const body = await response.json();
    const data = body?.data ?? body;
    // `port` 也当成正身特征：随便一个返回 {ok:true,pid} 的 mock/dev server 不带 port，它就不算本平台。
    if (data?.ok !== true || typeof data?.pid !== "number" || typeof data?.port !== "number") return undefined;
    return {
      pid: data.pid,
      port: data.port,
      buildId: typeof data.buildId === "string" ? data.buildId : undefined,
    };
  } catch {
    return undefined;
  }
}

async function healthy(port) {
  return (await healthInfo(port)) !== undefined;
}

/**
 * 该去问哪些端口：配置端口（`API_PORT`）、`listen.json` 记录的实际端口、旁路身份记录里的端口，去重保序。
 * 三个都要问，因为单元 `Environment=API_PORT=` 与当前 shell 的 `API_PORT` 可能不一致：只看配置端口，
 * `status` 会对一个活着的平台报 down，`stop` 会报 not running 并把 pid 文件删掉 —— 平台还在跑，
 * 而账已经结了（2026-11-01 评审实测）。`listen.json` 会被 `start` 删掉重写、也可能丢，
 * 所以再加一条“上次写 pid 文件时记的端口”，别让状态的唯一来源是一只可能不在的文件。
 */
async function candidatePorts() {
  const ports = [];
  if (PORT > 0) ports.push(PORT);
  try {
    const { layout } = await loadPlatformLayer();
    const recorded = Number(JSON.parse(readFileSync(path.join(layout.runtimeRoot, "listen.json"), "utf8")).port);
    if (Number.isFinite(recorded) && recorded > 0 && !ports.includes(recorded)) ports.push(recorded);
  } catch { /* 没有记录就只认 API_PORT */ }
  const metaPort = readPidMeta()?.port;
  if (typeof metaPort === "number" && metaPort > 0 && !ports.includes(metaPort)) ports.push(metaPort);
  return ports;
}

/** 准备监听的端口：给了 API_PORT 就用它；`API_PORT=0`（内核挑端口）时读上次的 listen.json。 */
async function effectivePort() {
  if (PORT > 0) return PORT;
  const ports = await candidatePorts();
  return ports[0];
}

/** 本平台**实际**在哪个端口应答：按候选端口逐个验明正身，答应的那个就是它。 */
async function livePort() {
  for (const port of await candidatePorts()) {
    if (await healthInfo(port)) return port;
  }
  return PORT > 0 ? PORT : undefined;
}

/**
 * 进程启动时间（`/proc/<pid>/stat` 第 22 字段，单位 clock ticks）。
 * 用途只有一个：**别拿一个刚观测到的 pid 当身份**。pid 会被复用，同一个数字在几十毫秒后就可能是
 * 另一个进程；之后 `killTree` 先试 `kill(-pid)`，会打掉一个无关进程的整个进程组。
 */
function startTimeOf(pid) {
  if (process.platform !== "linux" || !pid) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

/** 父进程 pid（`/proc/<pid>/stat` 第 4 字段）。 */
function parentOf(pid) {
  if (process.platform !== "linux" || !pid) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isFinite(ppid) && ppid > 0 ? ppid : undefined;
  } catch { return undefined; }
}

/**
 * `pid` 是不是 `root` 自己或它的后代。
 * 用途：判断「在应答的那个平台」是不是**本次刚起的那个**。只看“端口上有平台形状的 200”不够 ——
 * 陈旧 listen.json 指向的旧端口、或上次残留的实例同样 200，会把新实例的 EADDRINUSE 死讯伪装成就绪。
 */
function isSelfOrDescendant(pid, root) {
  if (process.platform !== "linux") return true;
  let current = pid;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (current === root) return true;
    current = parentOf(current);
  }
  return false;
}

/** 日志轮转：写到上限就往后滚，保留 3 份。不轮转的话 api.log 只增不减。 */
function rotateLog(file, maxBytes = 5 * 1024 * 1024, keep = 3) {
  try {
    if (!existsSync(file) || statSync(file).size < maxBytes) return;
    rmSync(`${file}.${keep}`, { force: true });
    for (let index = keep - 1; index >= 1; index -= 1) {
      if (existsSync(`${file}.${index}`)) renameSync(`${file}.${index}`, `${file}.${index + 1}`);
    }
    renameSync(file, `${file}.1`);
  } catch { /* 轮转失败不该挡住启动 */ }
}

async function start() {
  const port = await effectivePort();
  const info = await healthInfo(port);
  const existing = readPid();
  if (existing && isRunning(existing)) {
    // 只有它确实在该端口上以**本平台**的身份应答才算「已经在跑」。否则这个活着的 pid 是别的东西
    // （别的进程、或占着进程号的前世），照旧打印 already running 并 exit 0 会骗过两方：
    // 人（以为平台在）与 systemd（Type=forking 按 PIDFile 认领一个不属于本单元的进程，
    // 从此 `systemctl is-active` 说 active、`Restart=on-failure` 却永远不会触发）。
    if (info) {
      // 由 systemd 拉起时还要求：那个 pid 必须和我们同在一个 cgroup。Type=forking 只读 PIDFile、
      // 不检查 pid 是不是亲生的：pid 文件里是个住在别处的活进程时，systemd 会直接认领它
      // （单元 active、Restart 永不触发、MemoryMax / ManagedOOMPreference 全落在空 cgroup 上）。
      // 与其静默认领，不如启动失败，让 `systemctl status` 里看得到。
      // 判据用 SYSTEMD_EXEC_PID（只给 ExecStart 的主进程），不用 INVOCATION_ID（会被所有后代继承）。
      if (process.env.SYSTEMD_EXEC_PID === String(process.pid) && !sameCgroup(existing)) {
        fail(`[api] pid ${existing} 活着但不在本单元的 cgroup 里（systemd 会认领一个不属于它的进程）—— 先停掉它`);
      }
      if (!looksLikeOurs(existing)) {
        // pid 文件里的号已经不代表本平台了（被复用或换过实例），而端口上确实有本平台在跑。
        // 报一个错的 pid 会让人（和 systemd 的 PIDFile）指向错进程，所以按健康检查报的 pid 说。
        const message = `[api] warn: pid 文件里的 ${existing} 不是本平台进程（pid 复用/残留记录）；实际在跑的是 pid ${info.pid}`;
        // 和设备上看到的那句 `already running` 是一件事的两半：写 stdout，别让 `2>/dev/null` 把告警吞掉。
        console.log(message);
        try { appendFileSync(LOG_FILE, `${message}\n`); } catch { /* 日志不是必需品 */ }
      }
      console.log(`[api] already running (pid ${info.pid})`);
      return;
    }
    if (looksLikeOurs(existing)) {
      // 它可能是**另一个端口的实例**：pid 文件是各端口共用的，`PORT=8093` 起的第二个实例会被
      // 第一个的 pid 挡住。报「启动卡死」会把人引到错误的排查方向（平台其实好得很，在别的端口上）。
      for (const other of (await candidatePorts()).filter((candidate) => candidate !== port)) {
        const elsewhere = await healthInfo(other);
        if (!elsewhere) continue;
        const recorded = readPidMeta()?.port;
        fail(`[api] 本平台已经在 :${other} 上运行（pid ${elsewhere.pid}）`
          + `${recorded ? `，pid 文件记录的是端口 ${recorded}` : ""}——pid 文件 ${PID_FILE} 是所有端口共用的，`
          + `同一份数据根不支持第二个实例；要另起一个请给它独立的 XDG_RUNTIME_DIR（或 PROTO_AGENT_HOME）`);
      }
      fail(`[api] pid ${existing} 是本平台的进程，但 ${port ? `:${port}` : "任何端口"} 上没有应答（启动卡死？）—— 先 stop 再看 ${LOG_FILE}`);
    }
    fail(`[api] pid 文件里的 ${existing} 不是本平台进程（pid 复用/残留记录）—— 删掉 ${
      PID_FILE} 再启动，或先跑 stop 清理`);
  }
  // 端口上已经有人在应答而我们又没有可停的 pid：绝不能把「别人起的实例」当成自己刚起的那个。
  // 2026-11-01 评审发现：旧实例停不掉时，新实例 EADDRINUSE 秒退，`waitForReady` 却把旧实例的
  // 200 当成本次启动成功 → 部署脚本一路绿灯报「已带新代码运行」。
  if (info) {
    fail(`[api] :${port} 上有本平台实例在应答（pid ${info.pid}），但没有可停的 pid 文件 —— 先跑 stop 清掉那个孤儿实例`);
  }
  if (await portAnswers(port)) {
    // 不能叫人去跑 stop：stop 只停“本平台”（按 /api/health 的正身鉴定），对别的服务什么都不做，
    // 于是报错→照做→再报错，永远起不来。这里要说清是“别人占着端口”，并给出真正能查的命令。
    fail(`[api] :${port} 被一个非平台的服务占着（应答了，但不是本平台的 /api/health）—— 用 \`ss -ltnp | grep :${port}\` 找到它并释放端口`);
  }
  ensureReady();
  mkdirSync(RUNTIME_ROOT, { recursive: true });
  mkdirSync(path.dirname(LOG_FILE), { recursive: true });

  const { platform, layout } = await loadPlatformLayer();

  rotateLog(LOG_FILE);
  const log = openSync(LOG_FILE, "a");
  // 有看门狗时，PID 文件里放的是**看门狗**的 pid：stop 停它，它转停平台且不再拉起。
  // 看门狗自己的 stdout/stderr 不接 api.log，而是継承下去（systemd 拉时进 journal）：它是**重启的实现者**，
  // 它的日志必须出现在 systemd 那一侧，否则 `systemctl status` / journal 里看不到任何重启（NRestarts 永远是 0）。
  const child = spawn(process.execPath, WATCHDOG ? [SELF, "supervise"] : [ENTRY], {
    cwd: ROOT,
    stdio: WATCHDOG ? ["ignore", "inherit", "inherit"] : ["ignore", log, log],
    // 存活与宿主脱钩：宿主（dsh 的 scope、终端）走了，看门狗与平台仍活着。
    // POSIX = detached（平台层给）；Windows 只能靠 windowsHide——写 detached 会抵消它，弹黑窗口。
    ...platform.childSpawnOptions(),
    env: process.env,
  });
  closeSync(log);
  child.unref();
  writePidFile(child.pid);
  // 启动意图先落盘：进程被谁拉起来、盯的是哪个 root/端口，事后只靠这一行能一眼看明白。
  try {
    const startup = openSync(LOG_FILE, "a");
    writeSync(startup, `[api] start → ${WATCHDOG ? "watchdog" : "platform"} pid=${child.pid} port=${PORT} root=${ROOT}\n`);
    closeSync(startup);
  } catch { /* 日志不是必需品 */ }
  console.log(`[api] started (pid ${child.pid}${WATCHDOG ? ", supervised" : ""})`);
  warnIfForeignCgroup();

  const listenFile = path.join(layout.runtimeRoot, "listen.json");
  // 老的 listen.json 留着就是一颗雷：`waitForReady` 只看“文件里的端口有人应答平台形状”，
  // 而那个端口上可能是上一个实例（甚至别的数据根里的实例）→ 打印 ready、实际新实例已死。
  rmSync(listenFile, { force: true });
  const actualPort = await waitForReady(listenFile, child.pid);
  if (!actualPort) {
    // 子进程已经死了就别把它的 pid 留在文件里：留着会让下次 start 看到「已在运行」而原地返回，
    // 或者让 stop 去杀一个早就没了的 pid。活着但没监听则保留（它确实还占着这个实例）。
    if (!isRunning(child.pid)) clearPidFile();
    fail(`[api] 未在超时内就绪 —— 看 ${LOG_FILE}`);
  }
  console.log(`Agent Platform ready: http://${HOST}:${actualPort}/`);
  console.log(`Stop it with: node common/scripts/server.mjs stop`);
}

/**
 * 看门狗：起平台、监督它，死了就按退避重启；收到 SIGTERM/SIGINT 就停平台、退出、不再拉起。
 *
 * 由 `start` 以 `node server.mjs supervise` 起在**自己的进程组**里（detached），所以 `stop` 发一个
 * 组信号就能同时叫停看门狗与平台；看门狗又把平台起在**同一**进程组（detached:false），保证这一点。
 */
async function supervise() {
  const { platform } = await loadPlatformLayer();
  const { Supervisor, HangDetector } = await import(pathToFileURL(path.join(ROOT, "dist", "common", "server", "watchdog.js")).href);
  mkdirSync(path.dirname(LOG_FILE), { recursive: true });

  // 子进程是什么时候起的：卡死探测的宽限期从这里算，重启后重新给（首次启动可能还在构建）。
  let childStartedAt = Date.now();
  const supervisor = new Supervisor({
    spawn() {
      rotateLog(LOG_FILE);
      const log = openSync(LOG_FILE, "a");
      const child = spawn(process.execPath, [ENTRY], {
        cwd: ROOT,
        stdio: ["ignore", log, log],
        ...platform.childSpawnOptions(),
        detached: false, // 与看门狗同组，stop 的组信号能一次带上两者
        // 告诉平台"有人监督我"：它的自重启只需以 RELAUNCH_EXIT_CODE 退出（见 server/restart.ts）。
        env: { ...process.env, PROTO_AGENT_SUPERVISED: "1" },
      });
      closeSync(log);
      childStartedAt = Date.now();
      return {
        pid: child.pid,
        kill: (signal) => platform.killTree(child, signal),
        onExit: (listener) => {
          let settled = false;
          const finish = (code, signal) => { if (!settled) { settled = true; listener(code, signal); } };
          child.once("exit", (code, signal) => finish(code, signal));
          // spawn 失败走的是 `error` 而非 `exit`（比如 ENTRY 不存在）——不接的话看门狗会以为
          // 子进程还活着，永远不重启。两者只认先到的那个。
          child.once("error", (error) => { console.error(`[watchdog] 平台启动失败: ${error?.message ?? error}`); finish(null, null); });
        },
      };
    },
    onStopped: () => process.exit(0),
    // 放手：连续失败超出策略上限。以非 0 退出，让 systemd 的 Restart= 记账，次数用尽后单元进 failed
    // （`systemctl status` 里看得见），而不是看门狗在暗处无限重启、外面一片绿。
    onGiveUp: (attempts) => {
      logLine(`[watchdog] 连续 ${attempts} 次拉起失败，放手让 systemd 接管`);
      process.exit(1);
    },
    log: (message) => logLine(`[watchdog] ${message}`),
  });

  const shutdown = (signal) => {
    supervisor.stop(signal);
    // 兜底：子进程万一赖着不退，别让 stop 永久挂住（平台自身停机上限 1.5s）。
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  supervisor.start();

  // 卡死探测：「进程在、HTTP 不应答」是进程级监督看不见的那一半。
  // 2026-10-25 部署撞过：进程活着、端口不听、日志空白，没人重启它，只能靠人发现。
  // 宽限期是必要的：刚启动时要 import / 建库 / 首次构建，端口本来就没听，那不是卡死。
  if (PORT > 0) {
    const HANG_INTERVAL_MS = 20_000;
    const HANG_GRACE_MS = 60_000;
    const detector = new HangDetector(3);
    const timer = setInterval(() => {
      void healthy(PORT).then((ok) => {
        if (Date.now() - childStartedAt < HANG_GRACE_MS) { detector.observe(true); return; }
        if (!detector.observe(ok)) return;
        const failures = detector.consecutiveFailures;
        detector.observe(true); // 归零：这一轮已经判定了，重启后重新计数
        logLine(`[watchdog] 连续 ${failures} 次探测不通 :${PORT}（进程还在），判定卡死 → 强制重启`);
        supervisor.forceRestart("hang");
      });
    }, HANG_INTERVAL_MS);
    timer.unref?.();
  }
}

async function waitForReady(listenFile, pid) {
  for (let i = 0; i < 120; i += 1) {
    if (!isRunning(pid)) return undefined;
    // “有人应答”不算就绪：应答的那个必须是自己这个进程树里的（我在等刚 spawn 的子进程，
    // 而端口/ listen.json 里可能写的是上一次实例的端口）。
    if (existsSync(listenFile)) {
      try {
        const info = JSON.parse(readFileSync(listenFile, "utf8"));
        const answer = info.port ? await healthInfo(info.port) : undefined;
        if (answer && isSelfOrDescendant(answer.pid, pid)) return info.port;
      } catch { /* 还没写完，继续等 */ }
    }
    if (PORT > 0) {
      const answer = await healthInfo(PORT);
      if (answer && isSelfOrDescendant(answer.pid, pid)) return PORT;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

/** 等到这些 pid 都不在了；退不干净返回 false。 */
async function waitUntilGone(pids, timeoutMs) {
  const alive = () => pids.some((pid) => pid && isRunning(pid));
  const deadline = Date.now() + timeoutMs;
  while (alive()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

async function killOne(pid, signal) {
  const { platform } = await loadPlatformLayer().catch(() => ({ platform: undefined }));
  try {
    if (platform) platform.killTree(pid, signal);
    else process.kill(pid, signal);
  } catch { /* 已经没了 */ }
}

/** 停不到就返回 false（由调用方决定退出码）—— 不在里面直接写 `process.exitCode`：
 * `restart` 会先调 stop 再 start，stop 里置的失败码会跟着活到「新实例已经起来了」之后，
 * 把一次成功的 restart 报成失败（评审实测：restart 退出码 1，而 `status` 显示 up）。 */
async function stopOnce() {
  const port = await livePort();
  const info = await healthInfo(port);
  const pid = readPid();

  // 停机账上要同时记【pid 文件里那个（看门狗）】和【/api/health 报的平台本体】。
  // 看门狗自己有 3s 兜底退出（supervise），平台若在 SIGTERM 后卡住没走（同步落盘 / 被 STOP），
  // 只等看门狗会得到「已停」的假象：pid 文件一删，`stop` 从此报 not running，`start` 又因端口
  // 有人应答而拒绝 —— 没人能停也没人能起（2026-11-01 评审实测过这条链路）。
  if (pid && !looksLikeOurs(pid)) {
    console.log(`[api] pid 文件里的 ${pid} 不是本平台进程（pid 复用或残留记录）—— 不发信号，只清掉这条记录`);
  }
  const watchdog = pid && looksLikeOurs(pid) ? pid : undefined;
  // 端口上那条账也要验正身：`/api/health` 的字段任何服务都能伪造，而 `killOne` 打的是**整组**信号。
  // 自称是本平台、实际不是（端口被顶替/冒名）时停手——宁可报“停不掉”，也不要把别人的进程组带走。
  const impostor = info !== undefined && !looksLikeOurProcess(info.pid);
  if (impostor && info) {
    const message = `[api] :${port} 上的 /api/health 自称 pid ${info.pid}，但那个进程不是本平台（冒名或端口被顶替）—— 不发信号`;
    console.error(message);
    try { appendFileSync(LOG_FILE, `${message}\n`); } catch { /* 日志不是必需品 */ }
    return { ok: false, targets: [] };
  }
  const body = info && isRunning(info.pid) ? info.pid : undefined;
  // 便宜话不说：只杀本体 = 看门狗把它拉回来，等于这个 stop 白干（还会被当成"重启了一次"）。
  // 所以本体在、pid 文件里却没有它的看门狗时，顺着 ppid 把看门狗补齐再一起停。
  const bodyWatchdog = body && !watchdog ? supervisorOf(body) : undefined;
  const targets = [...new Set([watchdog, bodyWatchdog, body].filter(Boolean))];
  // 记下身份（启动时间）：超时后要决定“把哪个 pid 写回文件”，不能拿一个可能已被复用的 pid 去写，
  // 否则下次 stop 会 `kill(-pid)` 打掉一个无关进程的整个进程组。
  const identities = new Map(targets.map((target) => [target, startTimeOf(target)]));
  if (targets.length === 0) {
    console.log("[api] not running");
    clearPidFile();
    return { ok: true, targets };
  }
  if (body && !watchdog) {
    console.log(`[api] 发现孤儿平台进程 pid ${body}（pid 文件已失效或看门狗已退）—— ${
      bodyWatchdog ? `连它的看门狗 pid ${bodyWatchdog} 一起停（只停本体会被它拉起）` : "直接停它"}`);
  }
  for (const target of targets) await killOne(target, "SIGTERM");
  // 先等它们真退出，再删 pid 文件。反过来的话（旧写法：发完信号立刻 rm），进程没在这几十毫秒里走完
  // 清理，紧跟其后的 start 读不到 pid → 判定「没在跑」→ 再拉一个实例抢同一个端口。
  const gone = await waitUntilGone(targets, STOP_WAIT_MS);
  if (!gone) {
    const survivor = targets.find((target) => isRunning(target));
    // 身份对不上就不写回：宁可不写，也不要让下一次 stop 拿着别人的 pid 去整组 kill。
    const sameProcess = survivor !== undefined && identities.get(survivor) !== undefined
      && startTimeOf(survivor) === identities.get(survivor);
    try { if (sameProcess) writePidFile(survivor); } catch { /* 写不了就算了 */ }
    console.error(`[api] stop 失败：pid ${survivor ?? "?"} 在 ${STOP_WAIT_MS}ms 内没退出`
      + `${sameProcess ? "（pid 文件已指向它）" : "（pid 身份已变，未写回）"}`);
    return { ok: false, targets };
  }
  clearPidFile();
  return { ok: true, targets };
}

/**
 * 停机：**到平台真的不在了才算成功**。
 *
 * 只等「pid 都退出了」是不够的：pid 文件失效时 `stop` 只会选到平台本体、选不中看门狗，看门狗随即将它
 * 重新拉起 —— 以前这里会开心地报 `stopped`、顺手删掉 pid 文件，于是平台还在应答、账已经结了：
 * 下一次 `stop` 报 not running、`start` 又因「端口有孤儿」拒绝，谁都收拾不了它（评审实测）。
 * 所以停完必须回头看 rm 口：还有平台应答就再停一轮，还不行就报失败。
 */
async function stop() {
  const first = await stopOnce();
  if (!first.ok) return false;
  if (first.targets.length === 0) return true;
  const port = await livePort();
  const residue = await healthInfo(port);
  if (!residue) {
    console.log(`[api] stopped (pid ${first.targets.join(", ")})`);
    return true;
  }
  console.log(`[api] warn: 停掉 pid ${first.targets.join(", ")} 之后 :${port} 又有平台应答（pid ${residue.pid}）——再停一轮`);
  await stopOnce();
  const again = await healthInfo(await livePort());
  if (again) {
    console.error(`[api] stop 失败：:${port} 仍有平台应答（pid ${again.pid}）——看门狗可能还在拉起它`);
    return false;
  }
  console.log(`[api] stopped (pid ${first.targets.join(", ")})`);
  return true;
}

async function status() {
  const port = await livePort();
  const info = await healthInfo(port);
  const pid = readPid();
  if (info) {
    // 应答的事实优先于 pid 文件：pid 文件没了/失效但端口上还有平台，就是孤儿实例，得说清楚。
    const orphan = pid && looksLikeOurs(pid) ? "" : "（pid 文件失效：孤儿实例，跑 stop 清理）";
    console.log(`api   up     (pid ${info.pid}, port ${port})${orphan}`);
    return;
  }
  if (pid && isRunning(pid)) {
    const what = looksLikeOurs(pid) ? "本平台进程，但端口上没有应答" : "不是本平台进程（pid 复用/残留）";
    console.log(`api   down   (pid ${pid}: ${what}, port ${port ?? "?"})`);
    return;
  }
  console.log("api   stopped");
}

switch (command) {
  case "start": await start(); break;
  case "supervise": await supervise(); break;
  case "stop": if (!(await stop())) process.exitCode = 1; break;
  case "restart": {
    // stop → wait for the old process to actually exit → start. Starting immediately used to race
    // the dying process for the listen port, and the new instance could fail to bind.
    // pid 文件里的号可能已经不代表本平台（pid 复用/残留记录）。对它 `waitForExit` 会白等一个
    // 无关进程到超时，把一次其实成功的 restart 报成「旧实例没停掉」——只等确认属于本平台的那个。
    const recorded = readPid();
    const previous = recorded !== undefined && looksLikeOurs(recorded) ? recorded : undefined;
    const stopped = await stop();
    // 旧实例没退出就不要再起：否则新实例 EADDRINUSE 秒退，而「端口上有应答」会把失败伪装成成功。
    if (!stopped) fail("[api] restart 中止：旧实例在超时内没停掉");
    if (previous && !(await waitForExit(previous, STOP_WAIT_MS))) fail(`[api] restart 中止：旧实例 pid ${previous} 没能停掉`);
    await start();
    break;
  }
  case "status": await status(); break;
  default: fail("Usage: node common/scripts/server.mjs {start|stop|restart|status}");
}
