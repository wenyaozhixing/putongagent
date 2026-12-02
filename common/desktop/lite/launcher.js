// 精简版启动器：起后端 → 等端口 → 用系统自带 Edge 的 app 模式开窗。
//
// **两种宿主**（同一份后端逻辑，只差一个开关 PROTO_AGENT_SHELL）：
//   · 不带它：本文件自己开 Edge `--app=` 窗口 + 起 PowerShell 托盘（老路径，也是没有 WebView2 运行时的回退）；
//   · 带它：窗口与托盘在 ProtoAgentShell.exe（WebView2 壳）里，本文件只当后端监督者。
//     壳的窗口关=隐藏、点托盘=瞬间显示，这是 Edge app 窗口做不到的（关窗即进程退出）。
//
// 为什么不用 Electron：见 docs/详细设计/16 §二十——Electron 自带浏览器内核 316MB，
// 压缩后也要 ~107MB，装机包永远下不到 100MB 以下。Windows 10/11 自带 Edge（WebView2 内核同源），
// 用它的 `--app=` 模式开一个没有地址栏的独立窗口，内核体积就是 0。
//
// 为什么后端要脱离启动器进程：NSIS 编译出来的启动器 exe 退出时会**连带杀掉子进程**，
// 之前后端刚起来就被带走，表现为"界面打不开"。所以这里不阻塞等待，只负责派生 + 开窗 + 收尾。
//
// 它一共管四件事（都写日志到 <数据目录>\launcher.log，出问题直接看这个文件）：
//   1. 单实例：第二个启动器不再起一份后端，只把已有窗口叫到前面；
//   2. 托盘：关掉窗口后 Agent 继续在后台跑（要真正退出走托盘菜单的「退出」）；
//   3. 新版本下载完时问用户一句「现在装 / 稍后」（点「是」就是让后端把安装向导打开）；
//   4. 当后端的监督者：后端自重启时只会退出（PROTO_AGENT_SUPERVISED=1，见 common/server/restart.ts），
//      由启动器把它重新拉起来（退避与 common/server/watchdog.ts 一致）。
//
// 升级的**检查、下载、打开安装向导都在后端**（common/server/desktop-update.ts）：状态要显示在界面上，
// 而界面就是后端端口上的一个普通网页，放后端才能同源、不用第二个端口、也不用 CORS。
// **换文件不归我们管**：安装包一打开就是官方安装器在干活——它请旧版本退出（quit.requested → 本进程
// 收尾退出）、覆盖文件、装完自己把新版打开。启动器只负责"收到退出请求就把自己收干净"。
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 数据目录：旧的全量包（Electron，已退役）与精简包**共用同一个** `%LOCALAPPDATA%\ProtoAgent`，
// 也是后端在安装态自己解析出来的平台数据目录（platforms/windows/os.ts 的 dataHome）。
// 三处必须是同一个名字，否则同一个用户换个包就"智能体 / 模型 Key 全没了"。
//
// 0.1.40 及更早的精简版用的是旧名 PutongAgentLite（试验期产品名）。老用户第一次启动新版时**整体迁移**，
// 不能只改这一行：改名会让人以为数据丢了，所以要搬过去；搬不动就退回旧目录继续用，下次再试。
const LOCAL_APPDATA = process.env.LOCALAPPDATA ?? homedir();
const CANONICAL_HOME = path.join(LOCAL_APPDATA, "ProtoAgent");
const LEGACY_HOME = path.join(LOCAL_APPDATA, "PutongAgentLite");
let HOME = CANONICAL_HOME;
let migrationNote = "";
if (existsSync(LEGACY_HOME)) {
  if (!existsSync(CANONICAL_HOME)) {
    try {
      renameSync(LEGACY_HOME, CANONICAL_HOME);
      migrationNote = `数据目录已迁移：${LEGACY_HOME} → ${CANONICAL_HOME}`;
    } catch { /* 被占用或跨卷：退回复制 */ }
  }
  if (existsSync(LEGACY_HOME)) {
    try {
      // force:false / errorOnExist:false = 只补新目录里没有的文件，不覆盖新数据。
      cpSync(LEGACY_HOME, CANONICAL_HOME, { recursive: true, force: false, errorOnExist: false });
      try {
        renameSync(LEGACY_HOME, `${LEGACY_HOME}.migrated`);
        migrationNote = `数据目录已复制迁移：${LEGACY_HOME} → ${CANONICAL_HOME}（旧目录留作 .migrated 备份）`;
      } catch {
        migrationNote = `数据目录已复制到 ${CANONICAL_HOME}；旧目录 ${LEGACY_HOME} 因占用暂未改名`;
      }
    } catch (error) {
      // 复制失败：这次先用旧目录，保证用户能看到自己的数据；下次启动再试迁移。
      HOME = LEGACY_HOME;
      migrationNote = `数据目录迁移失败，本次继续使用旧目录：${error instanceof Error ? error.message : error}`;
    }
  }
}
mkdirSync(HOME, { recursive: true });
const fd = openSync(path.join(HOME, "launcher.log"), "a");
const log = (m) => { try { writeSync(fd, `[${new Date().toISOString()}] ${m}\n`); } catch {} };
if (migrationNote) log(migrationNote);

const PORT = Number(process.env.PORT ?? 8699);
// 窗口壳（NativeShell：WebView2 + 托盘）在跑的标记。设了它，本进程就只当后端的监督者：
// 不开 Edge 窗口、不起 PowerShell 托盘、也不消费 window.requested（那三件事壳自己做了）。
// 两边靠这一条开关分工，而不是两套启动路径——后端拉起、退避重启、退出纸条、升级让位全留在这里。
const SHELL_MODE = process.env.PROTO_AGENT_SHELL === "1";
// 谁启动了我（壳模式才有意义）：壳被结束/崩掉时，本进程要跟着收工，否则「托盘没了、node.exe 还在」，
// 下次安装器换文件就被它自己占着（用户看到「抽取: 无法写入文件 node.exe」）。
const SHELL_PID = SHELL_MODE ? Number(process.env.PROTO_AGENT_SHELL_PID || process.ppid || 0) : 0;
const base = `http://127.0.0.1:${PORT}`;
// 「运行时」这一层显不显示，由**包自己**回答（payload 里的 runtime-picker.txt，见 build.mjs 的
// `--runtime-picker`）：读到就给界面的 URL 加一个参数，读不到就是自动判定（历史行为）。
const PICKER = (() => { try { return readFileSync(path.join(HERE, "runtime-picker.txt"), "utf8").trim(); } catch { return ""; } })();
log(`--- 启动 ${process.argv[1]} (node ${process.versions.node}) 端口=${PORT} 数据目录=${HOME}`);

// 包里自带一份 git（MinGit，见 mingit.json）。Windows 上没有 git 是常态，而 git 是 Agent 仓库、
// 派生快照与自进化提交的硬依赖——所以先把它挂到 PATH 最前面：本进程下面的 git 预检、后端、
// 以及**后端派生的所有 git 子进程**（Agent 自己跑的 `git commit` 也算）都直接用这一份。
// 只挂 cmd/，不挂 ucrt64/bin（那里面一整套 mingw 工具会盖掉用户系统的 ssh/curl）。
// 与后端 common/engine/storage/bundled-git.ts 是同一件事，但这里不能 import —— 启动器是独立脚本，
// 不进后端那份 esbuild bundle，只能各写一遍（改动时两处都要动）。
const BUNDLED_GIT = path.join(HERE, "mingit", "cmd");
if (existsSync(path.join(BUNDLED_GIT, "git.exe"))) {
  const pathKey = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  const current = process.env[pathKey] ?? "";
  if (!current.split(path.delimiter).includes(BUNDLED_GIT)) {
    process.env[pathKey] = current ? `${BUNDLED_GIT}${path.delimiter}${current}` : BUNDLED_GIT;
  }
  log(`已把自带 git 挂进 PATH：${BUNDLED_GIT}`);
} else {
  log(`包里没有自带 git（${BUNDLED_GIT} 不存在），用系统里的`);
}

const SHELL_PS1 = path.join(HERE, "shell.ps1");
const EDGE_PROFILE = path.join(HOME, "edge-profile");

/**
 * 「我们这份 profile 的 Edge 主进程」在 PowerShell 里的筛选条件。
 *
 * 必须容忍引号：Edge 自己会把参数写回成 `--user-data-dir="C:\..."`，早先按无引号写 `-like`
 * 通配，实测匹配 **0 个进程**（VM 上验证：old=0 / new=1）——于是「关旧窗口」「1002 后接管窗口」
 * 全部静默失效，升级完用户又看见两个 Proto-Agent。
 * `[regex]::Escape` 处理路径里的反斜杠；路径只用单引号包裹，不含单引号本身。
 */
const PROFILE_WHERE = `$_.Name -eq 'msedge.exe' -and $_.CommandLine -match ('--user-data-dir="?' + [regex]::Escape('${EDGE_PROFILE}')) -and $_.CommandLine -notmatch 'type='`;
const EDGE_PREFS = path.join(EDGE_PROFILE, "Default", "Preferences");

/**
 * 关掉**我们这份 profile** 的 Edge 窗口（浏览器主进程一死，它的窗口与渲染子进程跟着走）。
 *
 * 为什么非这样不可：`spawn(msedge --app …)` 拿到的常常只是一根**转交进程**——这份 user-data-dir
 * 已经有浏览器在跑时，它把 URL 交过去，自己立刻以 1002 退出。于是窗口从头到尾不属于我们 spawn 的
 * pid，`win.kill()` 关不掉它。实测（VM）：安装器写 quit.requested 让旧版本退出，启动器确实退了，
 * 但那个 Edge 浏览器进程连着窗口还活着；安装器再把新版拉起来 → 用户看见**两个 Proto-Agent**。
 *
 * 只认 `--user-data-dir=<我们自己的 profile>`，绝不按名字杀 msedge：用户自己开的 Edge 不能动。
 * 必须是**同步**的：启动时要先关干净再开窗，收尾时要关干净再退出（退早了安装器就会把新版拉起来，
 * 然后被我们晚到的这一刀连新窗口一起收掉）。
 */
function closeProfileWindows() {
  if (!existsSync(EDGE_PROFILE)) return 0;
  const script = `@(Get-CimInstance Win32_Process | Where-Object { ${PROFILE_WHERE} }) | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }`;
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", timeout: 15000 });
    const killed = String(out).split("\n").map((line) => line.trim()).filter((line) => /^\d+$/.test(line));
    if (killed.length) log(`已关掉残留的本程序窗口进程：${killed.join(",")}`);
    if (killed.length) {
      // 等浏览器真的退，不等的话接着 spawn 会被当成转交（1002）又落到那个正在死的进程上。
      try { execFileSync("powershell.exe", ["-NoProfile", "-Command", `Start-Sleep -Milliseconds 400`], { stdio: "ignore", timeout: 5000 }); } catch { /* 睡不到就算了 */ }
    }
    return killed.length;
  } catch (error) {
    log(`关旧窗口失败（不影响本次启动）：${error.message}`);
    return 0;
  }
}
const QUIT_FILE = path.join(HOME, "quit.requested");
// 托盘菜单「打开主界面」/ 双击 / 第二次启动都只写这张纸条，由**在跑的这个启动器**开窗：它才知道窗口还在不在
// （关掉窗口后 Edge 进程就没了，别处只能扑空）。见 shell.ps1 的 tray 分支与最后的轮询。
const OPEN_FILE = path.join(HOME, "window.requested");
const LOCK_FILE = path.join(HOME, "launcher.pid");
const UPDATES_DIR = path.join(HOME, "updates");
// 进程级的两个状态：托盘子进程、以及"正在收尾"。声明在顶部，因为单实例判定与开窗顺序都读到它们。
let quitting = false;
let tray = null;
// 窗口本体（Edge 的 app 进程）。关窗后置空——重启窗口与托盘「打开主界面」都要看它。
let win;

// ---------------------------------------------------------------- 单实例

/** 上一次启动留下的 pid 还活着吗。`process.kill(pid, 0)` 只探活，不发信号。 */
function alive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function backendUp() {
  try {
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch { return false; }
}

/**
 * 把已有窗口叫到前面（最小化的会先还原）。`pid` 是我们 spawn 的那个窗口进程，比标题匹配准；
 * 给不出来时 shell.ps1 退回按标题模糊匹配（Edge 的 app 窗口标题 = 页面标题）。
 * 返回 true 表示真的叫醒了一个窗口。
 */
/**
 * 找「同一个 profile 下真正持有窗口」的那个 msedge 进程（带 type= 的是渲染/子进程，不算）。找不到返回 0。
 * 只在 1002 转交场景用到：那时我们 spawn 的壳已经退出，窗口挂在别处进程上。
 */
function profileWindowPid() {
  try {
    const script = `Get-CimInstance Win32_Process | Where-Object { ${PROFILE_WHERE} } | Select-Object -First 1 -ExpandProperty ProcessId`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", timeout: 15000 });
    return Number(String(out).trim()) || 0;
  } catch { return 0; }
}

function focusExisting(pid) {
  try {
    // 同步起一次 powershell：要等它的退出码才知道有没有真的叫醒一个窗口。
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", SHELL_PS1, "-Action", "activate", "-Title", "Proto Agent"];
    if (pid) args.push("-WindowPid", String(pid));
    const result = spawn("powershell.exe", args, { stdio: "ignore" });
    return new Promise((resolve) => { result.on("exit", (code) => resolve(code === 0)); result.on("error", () => resolve(false)); });
  } catch { return Promise.resolve(false); }
}

/**
 * 端口上那个后端是**另一份安装**吗（同一个程序、不同目录）？
 *
 * 机器上留着旧副本（例如早期手工装到 `C:\dev\pa-install`）时，它会先占住 8699；新装的那份
 * 一连上去，界面里显示的版本和「程序目录」全是旧副本的——用户看到的就是「安装目录显示不对」。
 * 这种情况要把它请走并接管，而不是像同目录的第二个实例那样「让出监督权」。
 *
 * 两条路：先问后端自己（新版才答得出 repoRoot）；旧版本答不出来时，就问 Windows 这个端口
 * 到底是谁在听，再查那个进程的可执行文件在哪——只认我们自己那几个 exe 名，避免误杀别人的服务。
 */
async function servedElsewhere() {
  try {
    const r = await fetch(`${base}/api/platform`, { signal: AbortSignal.timeout(1500) });
    if (r.ok) {
      const info = await r.json();
      const normalize = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
      if (typeof info?.repoRoot === "string" && info.repoRoot && normalize(info.repoRoot) !== normalize(HERE)) {
        return { root: info.repoRoot, version: info.version ?? "?", pid: Number(info.pid) || 0 };
      }
      if (typeof info?.repoRoot === "string" && info.repoRoot) return null;
    }
  } catch { /* 旧版本可能答得不一样，落到下面按端口反查 */ }
  const owner = portOwnerPid();
  if (!owner) return null;
  const exe = processPath(owner);
  const name = path.basename(exe).toLowerCase();
  if (!["node.exe", "protoagent.exe", "protoagentlite.exe"].includes(name)) return null;
  const dir = path.dirname(exe);
  const normalize = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (!exe || normalize(dir) === normalize(HERE)) return null;
  return { root: dir, version: "?", pid: owner };
}

/** 谁在听 PORT（Windows 下用 netstat 反查，Pid 为正数才算数）。 */
function portOwnerPid() {
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes(`:${PORT}`) || !/LISTENING/i.test(line)) continue;
      const cols = line.trim().split(/\s+/);
      const pid = Number(cols[cols.length - 1]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  } catch { /* netstat 不在或没权限：当成查不到 */ }
  return 0;
}

/** 某个 pid 的可执行文件路径（拿不到就返回空串）。 */
function processPath(pid) {
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`], { encoding: "utf8", windowsHide: true }).trim();
  } catch { return ""; }
}

/** 结束某个进程及其子进程（Windows 用 taskkill /T：旧启动器会把它自己的后端重新拉起来）。 */
function killTree(pid) {
  if (!pid) return;
  try { execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* 已经不在了 */ }
}

/** 只结束这一个进程（**不带 /T**）：安装器可能是它派生出来的子孙，连坐会杀掉用户正在点的向导。 */
function endProcess(pid) {
  if (!pid) return false;
  try { execFileSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" }); } catch { /* 已经不在了 */ }
  // 杀没杀掉必须能看见：以前这行之后没有下文，于是「杀不掉 → 拉起 → 撞端口崩」能无限循环。
  return !alive(pid);
}

/** 现在有没有安装向导在跑：装的时候我们不去碰任何进程，否则会把用户正在点的窗口一起带走。 */
function installerRunning() {
  if (process.platform !== "win32") return false;
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", "(Get-Process -Name 'ProtoAgentSetup*' -ErrorAction SilentlyContinue | Measure-Object).Count"], { encoding: "utf8", windowsHide: true }).trim();
    return Number(out) > 0;
  } catch { return false; }
}

/** 等端口让出来（最多 ~6 秒）：请走旧副本后要等它真的释放，不然我们派的后端会撞 EADDRINUSE。 */
async function waitPortFree() {
  for (let i = 0; i < 20; i += 1) {
    if (!(await backendUp())) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

// 首次启动没有这个文件，读不到就当没人在跑（这里必须吞异常：真装到用户机器上第一次启动就是这种情况）。
const previousPid = (() => { try { return readFileSync(LOCK_FILE, "utf8").trim(); } catch { return "0"; } })();
const previous = Number(previousPid || "0");
if (alive(previous)) {
  // 上一次启动的进程还在：先等它的后端起好（双击快了会撞上这个窗口期），起来了就把窗口叫到前面，
  // 不起就接管（pid 被系统复用、或上一个实例正在死）。
  let ready = await backendUp();
  for (let i = 0; !ready && i < 10; i++) {
    if (!alive(previous)) break;
    await new Promise((resolve) => setTimeout(resolve, 800));
    ready = await backendUp();
  }
  const elsewhere = ready ? await servedElsewhere() : null;
  if (ready && elsewhere) {
    if (installerRunning()) {
      // 安装向导正在跑：这时候抢端口 / 杀进程会把用户正在点的窗口一起带走。这一次启动直接收工。
      log("安装向导正在跑：这次启动不再抢端口，装完它会打开新版");
      process.exit(0);
    }
    log(`端口上的后端来自另一份安装（${elsewhere.root} v${elsewhere.version}），请它退出后接管`);
    killTree(previous);
    endProcess(elsewhere.pid);
    await waitPortFree();
    ready = false;
  }
  if (ready) {
    const focused = await focusExisting();
    if (focused) log(`已有实例在跑（pid=${previous}），已把窗口叫到前面`);
    else {
      // 窗口已经被关掉（精简版把「关窗」当最小化到托盘）。用户点桌面图标 / 开始菜单就是想要一个窗口，
      // 这里静默退出＝「点了没反应」。让在跑的那个实例开窗：它才是窗口的主人。
      try { writeFileSync(OPEN_FILE, "open", "utf8"); log(`已有实例在跑（pid=${previous}），没有窗口，已请它开窗`); } catch (error) { log(`请已有实例开窗失败：${error.message}`); }
    }
    process.exit(0);
  }
  log(`锁里的进程 ${previous} 还在，但后端没起来，接管`);
}
writeFileSync(LOCK_FILE, String(process.pid), "utf8");

// 壳模式下的「托底保险」：壳是窗口与托盘的主人，它被任务管理器结束、WebView2 崩掉、或系统把窗口进程
// 收走时，窗口和托盘都消失了，但本进程还在跑——用户以为程序已经关了，实际 node.exe 一直占着安装目录
// 里的文件（升级时就卡在「无法写入文件 node.exe」）。所以这里盯着壳的 pid，壳一没就自己收干净退出。
// 壳活着时（关窗=隐藏）什么都不做，正常使用完全不受影响。
if (SHELL_PID) {
  const shellWatch = setInterval(() => {
    if (quitting) return;
    if (!alive(SHELL_PID)) shutdown("窗口壳已经不在了（被结束或崩溃）");
  }, 3000);
  shellWatch.unref?.();
}

// 托盘与后端同时起：等后端就绪的那几秒足够 PowerShell 把图标挂上了，所以开窗前不必再多等。
const trayPromise = SHELL_MODE ? Promise.resolve(null) : startTray();

// ---------------------------------------------------------------- 后端

// 预装的运行时依赖（目前只有 `claude-acp`，见 build.mjs 的 `--with-claude-acp`）：放在安装目录的
// `deps\` 下，与「点接入」时装到数据目录的布局完全一样。把根目录交给后端，命令解析会优先用用户
// 后来自己装到数据目录的那份，其次才是随包的这份。
const BUNDLED_DEPS = path.join(HERE, "deps");
if (existsSync(BUNDLED_DEPS)) log(`已把预装运行时依赖挂上：${BUNDLED_DEPS}`);

// `PROTO_AGENT_LAUNCHER` 是本进程向**后端**说的：「你上面还有一个启动器，它会看 `<数据目录>\quit.requested`」。
// 后端据此才敢注册 `POST /api/desktop/quit`（见 common/server/routes/platform.ts）：界面里「不同意，退出」
// 在精简包中就是发一个同源请求 → 后端写纸条 → 这里每 3 秒读到就 shutdown()。没有这条，精简包首启门
// 只能给一句「请关闭标签页」，而点 ✗ 其实只是收进托盘，与用户看到的字对不上。
const env = { ...process.env, API_PORT: String(PORT), PROTO_AGENT_HOME: HOME, PROTO_AGENT_LITE: "1", PROTO_AGENT_DESKTOP: "1", PROTO_AGENT_LAUNCHER: "1", PROTO_AGENT_SUPERVISED: "1", PROTO_AGENT_BUNDLED_DEPS: BUNDLED_DEPS };

// 启动器同时是后端的**监督者**。后端收到「重启」时只做一件事：退出。重新拉起来是这里的事——
// 与已退役的 Electron 壳（原 scheduleBackendRestart）和 common/scripts/server.mjs 的看门狗同一套语义。
//
// 为什么不能像以前那样"后端一退就收工"：精简包里没有 common/scripts/server.mjs，而
// restart.ts 在「没人监督」时的分支会去 spawn 那个脚本（不存在）然后自己退出，于是用户点下的
// "重启"变成了"整个应用关掉"。给了 PROTO_AGENT_SUPERVISED 之后，重启 = 后端退出 + 这里拉起来，
// 窗口不需要挪。
let srv = null;
// 退避策略与 common/server/watchdog.ts 的 WatchdogPolicy 同参数：1s、2s、4s…封顶 30s，稳定 60s 归零。
let failures = 0;
let stableTimer = null;
/**
 * 连续失败上限，与 `common/server/watchdog.ts` 的 `maxAttempts` 同值。
 *
 * 没有上限的「拉起来—崩掉—再拉」就是重启风暴：2026-10-22 实测 109 次 `listen EADDRINUSE`，
 * 退避到 30 秒一次仍不肯停，用户看到的是页面反复「连接已断开」，launcher.log 一天涨到 54MB。
 * 到上限就停手并把原因写清楚——一个看得见的「起不来」远好过一个看起来在跑、其实一直在死的进程。
 */
const MAX_BACKEND_ATTEMPTS = 10;
/** 接管来的后端不受我们监督，靠这个间隔探活：它死了得有人捡起来。 */
const ADOPT_PROBE_MS = 15_000;
let adoptTimer = null;
/** 现在这个后端是不是我们派生的（false = 接管了端口上原本就有的那一份）。 */
let owned = true;

/**
 * 请走端口上的后端，返回「端口真的空了」。
 *
 * 以前这里不看结果：`endProcess` 的失败被静默吞掉，接着照样派生新后端——新后端只会再撞一次
 * `listen EADDRINUSE` 然后退出，于是「杀不掉 → 拉起 → 崩」无限循环。失败必须被看见，也必须能停。
 */
async function evictBackend(target, { tree = false } = {}) {
  if (!target) return await waitPortFree();
  if (tree) killTree(target);
  else if (!endProcess(target)) log(`结束端口持有者 pid=${target} 失败（多半是它由提权后的安装器拉起，普通权限杀不掉）`);
  const freed = await waitPortFree();
  if (!freed) log(`端口 ${PORT} 未释放（持有者 pid=${target}）`);
  return freed;
}

/** 接管端口上已有的后端：不派生、不杀它，改为探活兜底——它在，页面就能用；它死了，我们拉起新的。 */
function adoptBackend(reason) {
  owned = false;
  clearTimeout(stableTimer);
  log(`接管端口上已有的后端（${reason}），不再派生新后端`);
  clearInterval(adoptTimer);
  adoptTimer = setInterval(() => {
    if (quitting) return;
    void (async () => {
      if (await backendUp()) return;
      log("接管的那个后端不应答了，改为自己派生");
      clearInterval(adoptTimer);
      owned = true;
      failures = 0;
      spawnBackend();
    })();
  }, ADOPT_PROBE_MS);
  adoptTimer.unref?.();
}

/**
 * 起后端之前先问一句：端口上是不是已经有一个了？返回 true 表示已经接管，不要再派生。
 *
 * 锁文件里的 pid 已经死了，也不代表端口空着——启动器被强杀时 Windows 不会带走子进程，后端会
 * 留在 8699 上（它没人读 `quit.requested`，所以永远不退）。以前这里直接派生：新后端必然
 * EADDRINUSE 崩掉，再由退出分支去杀孤儿；杀不掉就是上面那个死循环。
 */
async function takeOverExisting() {
  if (!(await backendUp())) return false;
  if (installerRunning()) {
    log("安装向导正在跑：这次启动不再抢端口，装完它会打开新版");
    process.exit(0);
  }
  const elsewhere = await servedElsewhere();
  const target = elsewhere ? elsewhere.pid : portOwnerPid();
  if (elsewhere) log(`端口被另一份安装占着（${elsewhere.root} v${elsewhere.version}），请它退出后接管`);
  else log(`端口上是一个没有启动器的后端（pid=${target}），结束它并重新拉起`);
  if (await evictBackend(target, { tree: Boolean(elsewhere) })) return false;
  adoptBackend("端口上的后端杀不掉");
  return true;
}

function spawnBackend() {
  srv = spawn(process.execPath, [path.join(HERE, "server.mjs")], { cwd: HERE, env, stdio: ["ignore", fd, fd] });
  log(`后端已派生 pid=${srv.pid}`);
  clearTimeout(stableTimer);
  stableTimer = setTimeout(() => { failures = 0; }, 60_000);
  stableTimer.unref?.();
  srv.on("error", (error) => { log(`后端派生失败: ${error.message}`); if (!quitting) shutdown("后端派生失败"); });
  srv.on("exit", async (code, signal) => {
    log(`后端退出 code=${code} signal=${signal}`);
    if (quitting) return;
    clearTimeout(stableTimer);
    // 安装器在换文件（在线升级）：这时唯一正确的动作是把整棵树退干净，把 node.exe 让给它。
    // 以前这里只看端口：端口空着就照常退避重启——后端刚被安装器强杀，1 秒后又活过来，
    // 安装器正好在这时抽取 node.exe，用户看到的是 NSIS 那句「不能打开要写入的文件」。
    if (installerRunning()) {
      log("安装器正在换文件，停止监督（装完它会打开新版）");
      shutdown("安装器要换文件");
      return;
    }
    if (!owned) return;
    failures += 1;
    // 我们自己派的后端刚退，端口上却已经有健康的后端：那是**别的实例**（同一台机器上另一个
    // Windows 用户、或另一份安装）——它有自己的启动器在监督。这里再拉一个只会一遍遍撞端口
    // （listen EADDRINUSE），所以请它退出；请不走就接管，绝不无限重试。
    if (await backendUp()) {
      const elsewhere = await servedElsewhere();
      const target = elsewhere ? elsewhere.pid : portOwnerPid();
      if (elsewhere) log(`端口被另一份安装占着（${elsewhere.root} v${elsewhere.version}），请它退出后接管`);
      else log(`端口上是一个没有启动器的后端（pid=${target}），结束它并重新拉起`);
      if (!(await evictBackend(target, { tree: Boolean(elsewhere) }))) {
        adoptBackend("端口上的后端杀不掉");
        return;
      }
    }
    if (failures > MAX_BACKEND_ATTEMPTS) {
      log(`连续 ${failures - 1} 次起不来，停止监督（端口 ${PORT} 上可能还有别的进程占着，或数据目录被锁）`);
      shutdown("连续多次起不来");
      return;
    }
    const delay = Math.min(1000 * 2 ** (failures - 1), 30_000);
    log(`准备 ${delay}ms 后拉起后端（第 ${failures} 次）`);
    setTimeout(() => { if (!quitting) spawnBackend(); }, delay);
  });
  return srv;
}

if (!(await takeOverExisting())) spawnBackend();

let up = false;
for (let i = 0; i < 120; i++) {
  try { const r = await fetch(`${base}/api/platform`, { signal: AbortSignal.timeout(1500) }); if (r.ok) { up = true; log(`后端就绪（第 ${i + 1} 次探测）`); break; } }
  catch (error) { if (i % 10 === 0) log(`探测 ${i + 1}: ${error.name} ${error.message}`); }
  await new Promise((resolve) => setTimeout(resolve, 500));
}
if (!up) {
  log("后端 60 秒内没起来，放弃开窗");
  // 别把后端留成孤儿：它还占着端口 8699，下次启动会撞上「端口被占 + 锁里的 pid 已死」。
  try { srv.kill(); } catch { /* 已经退了 */ }
  process.exit(1);
}

tray = await trayPromise;

// ---------------------------------------------------------------- 窗口

/**
 * 关掉这个专用 Edge 配置里的「保存密码」。
 * 界面里的 API Key / 智能体密码都是真 `<input type="password">`，Edge 把它当登录表单，
 * 提交时弹「保存密码吗」气泡（还会把表单里的「提供商名字」当用户名一起存）。
 * 这个气泡是 Edge 自己的界面、不在网页里，所以 CSS / 组件改不动它；Chromium 也没有关它的命令行开关
 * （实测：`--disable-features` 换不出任何能关掉气泡的 feature），只剩 prefs / 策略这两条路。
 * 写进本配置（不动用户的日常 Edge）：Saved 密码功能整个停掉，设置页里的开关也显示为关。
 * 必须在启 Edge **之前**写：Edge 运行中会覆盖这份文件。
 */
function muteEdgePasswordManager() {
  try {
    mkdirSync(path.dirname(EDGE_PREFS), { recursive: true });
    let prefs = {};
    if (existsSync(EDGE_PREFS)) {
      try { prefs = JSON.parse(readFileSync(EDGE_PREFS, "utf8")); } catch { log("edge 配置读不动（坏了？），跳过关闭密码保存"); return; }
    }
    if (prefs.credentials_enable_service === false && prefs.profile?.password_manager_enabled === false) return;
    prefs.credentials_enable_service = false;
    prefs.profile = { ...(prefs.profile ?? {}), password_manager_enabled: false };
    writeFileSync(EDGE_PREFS, JSON.stringify(prefs), "utf8");
    log("已关掉内置 Edge 配置的密码保存（不再弹「保存密码」气泡）");
  } catch (error) {
    log(`关闭密码保存失败（只影响那个气泡，不影响开窗）：${error.message}`);
  }
}

muteEdgePasswordManager();

const edge = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe");
log(`Edge: ${edge} 存在=${existsSync(edge)}`);

/**
 * 开一个应用窗口。
 *
 * 必须能重复调用：精简版把「关窗」当成最小化到托盘，而关窗 = Edge 那个 app 进程真的退了
 * （窗口对象没了，AppActivate 也就没有东西可叫）。所以托盘「打开主界面」/ 双击 / 再点一次桌面图标，
 * 最终都是**在这里重新 spawn 一个窗口**，而不是去叫一个已经不存在的东西——那正是用户报的
 * 「右键菜单打不开主界面」。
 */
function openWindow() {
  win = spawn(edge, [
    `--app=${base}${PICKER === "show" || PICKER === "hide" ? `/?runtime=${PICKER}` : ""}`,
    `--user-data-dir=${EDGE_PROFILE}`,
    // 关掉首次运行向导 + 内置翻译：中文界面下 Edge 会弹「是否翻译此页面」，用户看到的是一个莫名的弹窗。
    "--no-first-run", "--no-default-browser-check", "--no-proxy-server",
    "--lang=zh-CN",
    "--disable-features=Translate,TranslateUI,msTranslate",
    // 关窗之后再点托盘 = 一次完整的浏览器冷启动，所以启动时能省的活全省掉：不在后台预热组件/同步/
    // 默认应用，也不加载用户扩展（这个 profile 就我们一家在用）。只影响浏览器自身，不影响页面里的请求。
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    "--disable-default-apps", "--disable-extensions", "--no-service-autorun",
    "--window-size=1280,800",
  ], { stdio: "ignore" });
  const current = win;
  log(`窗口已开 pid=${current.pid}`);
  current.on("error", (error) => log(`Edge 启动失败: ${error.message}`));
  current.on("exit", (code) => {
    if (win === current) win = undefined;
    if (quitting) return;
    // 1002 = Edge 把 URL 转交给**已经在跑的**同 profile 浏览器进程后自己退出（见 closeProfileWindows）。
    // 这不等于"窗口关了"：窗口在别人手里，照常往下走会把后端停掉、窗口却还挂着。
    if (code === 1002) {
      // 这不等于「没有窗口」：窗口就在同一个 profile 的别处浏览器进程里。若当成没窗口，之后每次
      // 「打开主界面」都会再 spawn 一个 → 用户看见两个 Proto-Agent。所以这里把那个进程接管过来。
      const pid = profileWindowPid();
      if (pid) { win = { pid }; log(`窗口已转交给已有的 Edge 浏览器进程 pid=${pid}（已接管）`); return; }
      log("窗口已转交给已有的 Edge 浏览器进程（取不到 pid，交由轮询再判定）");
      return;
    }
    // 有托盘就把杀掉窗口当作"最小化到托盘"：Agent 与定时任务还在跑，退出走托盘菜单。
    if (!tray) { shutdown(`窗口关闭 code=${code}`); return; }
    log(`窗口关闭 code=${code}，Agent 继续在后台跑（托盘可重新打开）`);
  });
}

// 走到这里说明没有别的实例在跑：之前留下的窗口（升级前那一版、或启动器自己崩过）已经没人管了，
// 先关干净再开自己的。不关的话，Edge 会把新 URL 转交给那个还活着的浏览器进程，多开一个窗口。
// 上一轮被强杀时留下的纸条必须在这里撕掉：500ms 轮询会把它当成「用户刚点了一次打开」，
// 于是在刚开的窗口之外再开一个——用户报的「两个 Proto-Agent」正是这条。
// 纸条是给「活着的那个进程」的，不是给下一次启动的。
for (const stale of [OPEN_FILE]) { try { rmSync(stale, { force: true }); } catch { /* 没有就算了 */ } }
if (SHELL_MODE) {
  // 壳模式下窗口在壳手里：既不需要关旧 Edge 窗口，也不该自己开一个。
  log("窗口壳已接管窗口与托盘，启动器只当后端监督者");
} else {
  closeProfileWindows();
  openWindow();
}

// ---------------------------------------------------------------- 依赖预检

/**
 * 没有 git 时后端仍会起来（降级启动：没有版本历史 / 派生 / 自进化提交，界面顶部也有提示条），
 * 但那是个**功能缺失**，不能只写日志——用户会以为"历史丢了"、"派生坏了"，而不是"少装了个东西"。
 * 当面说一次；之后由界面上的提示条常驻提醒，不再反复弹框。
 */
function gitReady() {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}

async function warnMissingGit() {
  if (gitReady()) { log("git 预检通过"); return; }
  log("[warn] 没有找到 git：版本历史/派生/自进化提交不可用（后端降级启动）");
  const marker = path.join(HOME, "git-warning.shown");
  if (existsSync(marker)) return; // 只当面说一次
  if (process.env.PROTO_AGENT_NO_PROMPT === "1" || !existsSync(SHELL_PS1)) return; // 无人值守/无桌面会话不弹
  try { writeFileSync(marker, new Date().toISOString(), "utf8"); } catch { /* 写不进去就每次提示，总比不提示强 */ }
  const message = "没有找到 git，以下功能暂时不可用：\n\n  · Agent 的版本历史\n  · 派生（继承）\n  · 自进化提交\n\nAgent 本身可以正常使用。装好 Git for Windows 后重启本程序即恢复，已有数据不受影响。";
  await new Promise((resolve) => {
    const child = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", SHELL_PS1,
      "-Action", "alert", "-Title", "Proto Agent 缺少 git", "-Message", message,
    ], { stdio: "ignore" });
    child.on("exit", resolve);
    child.on("error", resolve);
  });
}

void warnMissingGit();

// ---------------------------------------------------------------- 托盘

/** 起托盘（PowerShell NotifyIcon）。失败就老实回到"关窗即退出"，不假装有托盘。 */
async function startTray() {
  if (process.env.PROTO_AGENT_NO_TRAY === "1" || !existsSync(SHELL_PS1)) return null;
  const icon = path.join(HERE, "icon.ico");
  const child = spawn("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", SHELL_PS1,
    "-Action", "tray", "-OpenFile", OPEN_FILE, "-QuitFile", QUIT_FILE, "-IconPath", icon,
  ], { stdio: "ignore" });
  // 立刻退出的就是没起来（没有桌面会话 / 没有 .NET WinForms）。等一会儿再判断。
  const failed = await new Promise((resolve) => {
    child.on("error", () => resolve(true));
    child.on("exit", (code) => resolve(code !== 0));
    setTimeout(() => resolve(child.exitCode !== null), 1500);
  });
  if (failed) { log("托盘起不来（没有桌面会话？），关窗即退出"); try { child.kill(); } catch {} return null; }
  log("托盘已就位：关窗后 Agent 继续在后台跑");
  return child;
}

// ---------------------------------------------------------------- 升级

// 装自己不装：安装包一打开，官方安装器会先把旧版本请走（它往数据目录写 quit.requested，
// 本进程的轮询读到就收尾退出），然后覆盖文件、装完把新版打开。所以这里没有"安装脚本""安装锁"
// "待装纸条"——0.1.49~0.1.54 那一整套自己发明的升级协议全删了（见 docs/详细设计/07 的 §0）。
// 下载完也**不弹任何框**：进度与「安装」按钮都在「设置 → 升级」面板里，额外弹窗只是重复。

// ---------------------------------------------------------------- 收尾与轮询

function shutdown(reason) {
  if (quitting) return;
  quitting = true;
  log(`收工（${reason}）`);
  try { tray?.kill(); } catch { /* 已经退出 */ }
  try { win?.kill(); } catch { /* 已经关了 */ }
  // 关键：`win` 可能只是个转交后立刻退出的壳（见 closeProfileWindows），窗口真正挂在另一个
  // Edge 浏览器进程上。不按 profile 关一遍，安装器重启新版后旧窗口还在 → 两个 Proto-Agent。
  closeProfileWindows();
  try { srv.kill(); } catch { /* 已经退出 */ }
  try { if (readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) rmSync(LOCK_FILE, { force: true }); } catch { /* 无所谓 */ }
  // 纸条不清掉的话，下次启动会立刻"被要求开窗"/弹一次提示。
  try { rmSync(OPEN_FILE, { force: true }); } catch { /* 同上 */ }
  process.exit(0);
}

// 「打开主界面」的反应速度就是用户对「点了有没有反应」的全部判断，所以这条链路不吃轮询延迟：
// fs.watch 在纸条落地那一刻就回调（Windows 上毫秒级），比 500ms 轮询快一个数量级。
// 同时留一条 1s 兜底轮询——数据目录被搬动/重命名时 watch 会静默失效，那时轮询还能救回来。
let opening = false;
async function openRequested() {
  if (quitting || SHELL_MODE) return; // 壳模式下这张纸条由壳自己消费
  try {
    if (!existsSync(OPEN_FILE)) return;
    rmSync(OPEN_FILE, { force: true });
  } catch { return; }
  // watch 与 1s 轮询会同时命中同一张纸条：不挡住就会开出两个窗口。
  if (opening) return;
  opening = true;
  try {
    // 候选窗口有两个来源：我们 spawn 的那个；或者（1002 转交 / 上次启动留下的）profile 下
    // 真正持有窗口的浏览器进程。
    const candidate = win?.pid || profileWindowPid();
    if (candidate) {
      if (alive(candidate) && await focusExisting(candidate)) return;
      // 叫不醒它（进程早退了、或转交后那个 pid 已经作废）：这条信息是过期的，清掉。
      // 以前这里直接 return，于是永远卡在一个死 pid 上、什么都不发生——用户报的
      // 「双击图标没反应 / 托盘点了没动静」就是这条。点开界面是用户的明确意图，失败就得开新窗。
      if (win?.pid === candidate) win = undefined;
      log(`窗口 pid=${candidate} 叫不醒（进程已退出或没有窗口），改为新开一个`);
      const other = profileWindowPid();
      if (other && other !== candidate && alive(other) && await focusExisting(other)) { win = { pid: other }; return; }
    }
    openWindow();
  } catch (error) {
    log(`处理打开请求失败：${error.message}`);
  } finally { opening = false; }
}
/**
 * 退出请求（托盘「退出」/ 安装器换文件 / 首启条款门）。
 *
 * 为什么不能只靠 3 秒轮询：Windows 壳点「退出」后要等**这边**把后端收干净才退，这段时间它一直占着
 * 单实例互斥量。轮询越慢，这段"壳还在、但马上就要走"的空窗越长——用户在这几秒里双击桌面图标，
 * 新壳只能把请求丢给这个正在退出的旧壳，于是"点了没反应、得再点一次"。所以纸条一落地就处理。
 */
function quitRequested() {
  if (quitting) return;
  try {
    if (!existsSync(QUIT_FILE)) return;
    rmSync(QUIT_FILE, { force: true });
  } catch (error) {
    log(`读控制文件失败：${error.message}`);
    return;
  }
  shutdown("收到退出请求（托盘「退出」或安装器要换文件）");
}

// 上一次运行留下的退出纸条（安装器写了、但还没装完安装器就死了，或用户强行关机）：不删的话，
// 新版一启动就会被它杀掉，看上去就是「装完起不来」。**必须在下面挂监听之前清掉**：
// 兜底轮询一旦先读到它，刚起好的这一份就会立刻自杀。
try {
  const age = Date.now() - statSync(QUIT_FILE).mtimeMs;
  if (age > 60_000) { rmSync(QUIT_FILE, { force: true }); log(`丢弃上次运行遗留的退出请求（${Math.round(age / 1000)} 秒前写的）`); }
} catch { /* 没有这张纸条 */ }

try {
  const watcher = watch(HOME, () => { void openRequested(); quitRequested(); });
  // 目录被删/搬走时 watch 会抛 error；不接住就是未捕获异常，整个启动器跟着倒下。
  watcher.on("error", (error) => log(`监听打开/退出请求中断（轮询兜底）：${error.message}`));
  watcher.unref?.();
} catch (error) {
  log(`监听打开/退出请求失败（改用轮询）：${error.message}`);
}
// 兜底轮询：watch 在数据目录被搬动/重命名时会静默失效，那时这两条路还能救回来。
setInterval(() => { void openRequested(); quitRequested(); }, 1000);
