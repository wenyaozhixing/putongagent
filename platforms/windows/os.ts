import { closeSync, existsSync, openSync, readFileSync, readdirSync, readSync } from "node:fs";
import { spawnSync, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { CliInvocation, FileNamePolicy, PiShellFacts, PlatformLayer, SecretProtector, ShellInvocation } from "../types.js";
import { BREAKING_TEXT_RE, SCRIPT_ENTRY_RE } from "../types.js";
import { SEALED_VALUE_RE } from "../secret-format.js";

/** Windows：进程树用 taskkill，命令要补 .cmd/.exe 垫片，文件名校验更严。 */

function killTree(target: ChildProcess | number): void {
  const pid = typeof target === "number" ? target : target.pid;
  if (pid === undefined) return;
  // /T 连同后代；/F 强制——Windows 没有可用的优雅信号。
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } catch {
    // taskkill 不在或进程已退出。
  }
}

const WIN_ILLEGAL = /[<>:"/\\|?*\0-\x1f]/;
const WIN_ILLEGAL_GLOBAL = /[<>:"/\\|?*\0-\x1f]/g;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const winFileNamePolicy: FileNamePolicy = {
  isValidName(name: string): boolean {
    const normalized = name.trim();
    if (normalized === "") return false;
    // 控制符/格式符/行分隔符/反引号：身份名是目录名，但它同时会被原样插进每轮身份段
    //（`- 名字：\`${name}\``）——一个换行就能伪造出一条「- 事实：…」。以前这里只拦路径分隔符。
    if (BREAKING_TEXT_RE.test(normalized)) return false;
    if (normalized === "." || normalized === "..") return false;
    if (WIN_ILLEGAL.test(normalized)) return false;
    // Windows 会丢掉结尾的 `.` / 空格，保留名（CON/NUL…）建不出来。
    if (/[. ]$/.test(normalized)) return false;
    return !WIN_RESERVED.test(normalized);
  },
  sanitize(name: string): string {
    const cleaned = name.replace(WIN_ILLEGAL_GLOBAL, "_").replace(/[. ]+$/, "");
    const safe = WIN_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned;
    return safe === "" ? "_" : safe;
  },
};

function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
  // 已带路径分隔符或扩展名——按原样交给 spawn。
  if (/[\\/]/.test(command) || path.extname(command) !== "") return command;
  const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return command; // 找不到就原样返回，让 spawn 报 ENOENT。
}

function shellCommand(command: string): ShellInvocation {
  return { command: "cmd.exe", args: ["/d", "/s", "/c", command] };
}

/** cmd 里不需要加引号的字符集（保守：只要出现空白、引号、重定向、管道或变量前缀就加）。 */
const CMD_BARE_ARG_RE = /^[A-Za-z0-9_@+=:,./\\-]+$/;

/**
 * Windows 侧的字面量：`cmd.exe` **只认双引号**，POSIX 的单引号在这里是普通字符。
 *
 * 容易踩的规则：收尾引号前的连续反斜杠会被当成转义符吞掉引号，必须成倍（`C:\a\` → `"C:\a\\"`）。
 *
 * **有两条是 cmd 根本表达不了的，遇到就抛错，不拼一条会被二次解释的命令**（评审 2026-11-10 P1）：
 * - `%`：双引号挡不住 `%NAME%` 展开（`"%TEMP%"` 会变成展开后的路径，静默指到别处）；
 * - `"`：`\"` 只有程序的 CRT 认，cmd 自己会提前闭合引号，后面的 `&` `|` 就变成命令分隔符。
 * 静默放过这两条的后果是「参数悄悄变成另一个值」，比报错难查得多。真要传这类内容就不要走 shell。
 *
 * 换行同样没有意义（`cmd /c` 只有一行）——多行长文本一律落盘传路径。
 */
function quoteShellArg(value: string): string {
  if (/[%"]/.test(value)) {
    throw new Error(`无法安全传给 cmd.exe 的参数（含 % 或 "）：${value}——请改用不经过 shell 的方式传参`);
  }
  if (value !== "" && CMD_BARE_ARG_RE.test(value)) return value;
  const escaped = value.replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * npm 在 Windows 上的 `.cmd` 垫片里那一行真正的入口。
 *
 * 典型内容（`%_prog%` 是 `node.exe` 或 `node`）：
 *
 * ```bat
 * "%_prog%"  "%dp0%\node_modules\foo\bin\foo.js" %*
 * ```
 *
 * 垫片用 `%~dp0%`（带尾反斜杠）或 `%dp0%`（不带），两种都见过；`%~dp0%\` 要求一个分隔符，所以统一
 * 写成 `%~?dp0%\\`。`createRequire` 的第一个坑也是这个：`dp0` 后面有没有斜杠因包而异。
 */
const SHIM_SCRIPT_ENTRY_RE = /%~?dp0%\\([^"\r\n]+?\.(?:js|cjs|mjs))/i;

/**
 * 包的 `bin` 直接是**原生可执行**时 npm 生成的垫片形状。
 *
 * `cmd-shim` 只在入口有 shebang 时才写 `"%_prog%" …js`；入口是二进制（没有 shebang）就退化成一行：
 *
 * ```bat
 * "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
 * ```
 *
 * `@anthropic-ai/claude-code` 2.x 的 `bin` 正是 `bin/claude.exe`，所以用户机器上 `claude.cmd` 属于
 * 这一种——只认 `.js/.mjs` 的旧逻辑会把整个垫片判成"解不开"，最后什么都没交给 SDK。
 */
const SHIM_NATIVE_ENTRY_RE = /%~?dp0%\\([^"\r\n]+?\.exe)/i;

/**
 * 把一个 `.cmd` / `.bat` 垫片解析成"直接 spawn"的形态。
 *
 * - 脚本入口 → `{ command: process.execPath, prefixArgs: [入口] }`：用平台自己那个 node 起，不依赖
 *   用户 PATH 上有没有 node，也不让 `cmd.exe` 插进来吃掉 argv 里的引号与空格。
 * - 原生可执行入口 → `{ command: 那个 .exe }`：垫片本来就是"转发给 exe"，这里直接把 exe 交出去，
 *   与 `cmd /c claude.cmd` 等价（argv 还少过一道 cmd 解析）。
 *
 * `read` 可注入，Linux 上才能测这段。
 */
export function windowsShimInvocation(shim: string, read: (candidate: string) => string | undefined = readText): CliInvocation | undefined {
  const text = read(shim) ?? "";
  const script = SHIM_SCRIPT_ENTRY_RE.exec(text);
  if (script) return { command: process.execPath, prefixArgs: [path.join(path.dirname(shim), script[1]!)] };
  const native = SHIM_NATIVE_ENTRY_RE.exec(text);
  // 脚本垫片里也有 `%dp0%\node.exe`（`_prog` 的探测分支）：那是"用哪个 node 起"，不是目标程序。
  if (native && path.basename(native[1]!).toLowerCase() !== "node.exe") {
    return { command: path.join(path.dirname(shim), native[1]!), prefixArgs: [] };
  }
  return undefined;
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** 只读文件头几百字节：判 shebang 用不着整份文件，而无扩展名的文件可能是几十 MB 的原生二进制。 */
function readHead(file: string, bytes = 256): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 关不掉也只能算了 */ } }
  }
}

/**
 * 无扩展名的脚本（`#!` 开头）也不能直接 spawn。
 *
 * npm 与 DSH 桌面版自带的 CLI 都同时放两个文件：`dsh`（无扩展名的 node 脚本，给 POSIX 用）与
 * `dsh.cmd`（Windows 垫片）。用户按文档把 `bin\dsh` 填进「设置 → 运行时」，或平台自己去扫这个目录，
 * 拿到的就是前者。`CreateProcess` 只认 PE，交一个脚本给它只会得到 `ERROR_BAD_EXE_FORMAT`，在 Node 里
 * 就是那句 `spawn EFTYPE`——而这句话里没有任何线索指向「填错了哪个文件」。
 *
 * 所以首行是 `#!` 的就当脚本入口，换成「本机 node + 脚本」，与 `.js` 那条同路。
 * `read` 可注入，Linux 上才能测。
 */
export function shebangInvocation(script: string, read: (candidate: string) => string | undefined = readHead): CliInvocation | undefined {
  // 带扩展名的由另外两条判定负责（`.js` 走 SCRIPT_ENTRY_RE，`.cmd`/`.bat` 走垫片）。
  if (path.extname(script) !== "") return undefined;
  const head = read(script) ?? "";
  return head.startsWith("#!") ? { command: process.execPath, prefixArgs: [script] } : undefined;
}

/**
 * 见 {@link PlatformLayer.cliInvocation}。
 *
 * **PATH 解析之后**也要再判一次垫片：npm 全局装的 CLI 在 Windows 上只暴露 `foo.cmd` 垫片，调用方
 * 给的是裸名 `foo`（这正是各 adapter 的用法）。只在入参本来就带 `.cmd` 时才读垫片，等于让所有"用户
 * 自己装的 CLI"在 Windows 上落在 `spawn EINVAL`——Node 不会执行垫片。
 */
export function resolveCliInvocation(command: string, env: NodeJS.ProcessEnv = process.env): CliInvocation {
  // 带路径分隔符或扩展名的，调用方比这里知道得更多（例如 codex 已经把 `.cmd` 换成了 `codex.exe`），
  // 不再去 PATH 上猜；只有裸名字才查 PATH。
  const target = /[\\/]/.test(command) || path.extname(command) !== "" ? command : resolveExecutable(command, env);
  // 脚本入口（`.js`/`.cjs`/`.mjs`）：Windows 没有执行位这个概念，Node 也不会按文件关联去跑它——
  // 直接 spawn 只能得到 ENOENT。随包 dsh 的入口就是 `vendor/dsh/.../lib/bin.js`，不在这里换成
  // 「本机 node + 脚本」，表现就是「dsh 明明在包里、运行时目录里却没有它」（healthCheck 永远 false）。
  if (SCRIPT_ENTRY_RE.test(target)) return { command: process.execPath, prefixArgs: [target] };
  // 无扩展名的脚本：npm / DSH 桌面版自带的 `bin\dsh` 就是这种，交出去只得到 `spawn EFTYPE`。
  const shebang = shebangInvocation(target);
  if (shebang) return shebang;
  if (!/\.(cmd|bat)$/i.test(target)) return { command: target, prefixArgs: [] };
  // 垫片：读出真正的 JS 入口，用 node 直接起（argv 不经 cmd.exe 重新解析）。
  // 读不出来就交给 `cmd.exe /c` 起——**不是** `shell:true`（那会让我们所有 argv 都过一遍 cmd 的引号
  // 规则），只有这一个改不了口的垫片走那条路。不这么做的后果是 `spawn EINVAL`：Node 在 Windows 上
  // 起不了 `.cmd`，而 DSH 桌面版自带的 `dsh.cmd`（`%~dp0..\` + Electron-as-node）正好是这种垫片。
  return windowsShimInvocation(target) ?? { command: env.ComSpec ?? "cmd.exe", prefixArgs: ["/c", target] };
}

/**
 * 本机可用的 Git Bash。
 *
 * pi 自己只搜 `%ProgramFiles%\Git\bin` 与 `PATH`，而 Git for Windows 的安装器把 `Git\cmd`（那里只有
 * `git.exe`，**没有 `bash.exe`**）放进 PATH、把"仅为当前用户"的安装放进 `%LOCALAPPDATA%\Programs\Git`
 * （不是 `%LOCALAPPDATA%\Git`）——两个都是 pi 看不见的落点，"装了 Git 却还是没有命令通道"就是这么来的。
 *
 * 这里按「已知落点 → PATH 上 git.exe 反推 → PATH → 有限广度扫描」四级找，因为机器上的 bash 来源实在
 * 太多（Git for Windows 的用户级安装、Scoop、MSYS2、Cygwin、nix、装到 D 盘的 Git，甚至上面这些路径
 * 被改过）：只列几条精确路径，就等于把这些机器判成"没有 bash"，而那个判断一旦错了，模型每次调用
 * bash 都只会拿到 `No bash shell found`。扫描只下探一层（`<root>\<dir>\bin\bash.exe`、
 * `<root>\<dir>\usr\bin\bash.exe`），有界、每次都换新结果——agent 自己用命令行装了 Git 之后，新建的
 * 会话立刻能走 bash。
 *
 * **WSL 的 `bash.exe` 不算数**（见 `isWslBash`）：那不是 shell，是「启动 Linux 虚拟机」的启动器，交出去
 * 等于把每条命令都变成一次 WSL 启动——慢十几倍，而且 `C:\...` 路径在 Linux 里全废，agent 只能顺着
 * WSL 里的目录干活。`C:\Windows\System32\bash.exe` 这个遗留启动器就摆在 PATH 上，所以 PATH 与扫描
 * 两处都要过滤；全都过掉之后交给 PowerShell 兜底（见 `piShell`），才是"能找到 bash 就用、不能就用
 * PowerShell"。
 *
 * `exists`/`list` 可注入：Linux / macOS 上跑不了 Windows 的路径，单测靠它们验证优先级。
 */
export function findGitBash(env: NodeJS.ProcessEnv = process.env, exists: (candidate: string) => boolean = existsSync, list: (dir: string) => string[] = listDir): string | undefined {
  // 1. 已知落点，安装顺序即优先级：机器级 → 用户级 → 包管理器。
  const candidates: string[] = [];
  const add = (...parts: (string | undefined)[]) => {
    if (parts.some((part) => !part)) return;
    candidates.push(path.join(...(parts as string[])));
  };
  for (const base of [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]) add(base, "Git", "bin", "bash.exe");
  add(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"); // 用户级安装的真实默认落点
  add(env.LOCALAPPDATA, "Git", "bin", "bash.exe"); // 老版本 / 手工改过安装目录
  add(env.USERPROFILE, "scoop", "apps", "git", "current", "bin", "bash.exe");
  add(env.SystemDrive, "msys64", "usr", "bin", "bash.exe");
  add(env.SystemDrive, "cygwin64", "bin", "bash.exe");
  add(env.SystemDrive, "cygwin", "bin", "bash.exe");
  for (const candidate of candidates) if (exists(candidate)) return candidate;

  // 2. PATH 上的 `git.exe` 反推：安装器把 `Git\cmd` 放进 PATH，那里只有 `git.exe`，Git Bash 在同级的
  //    `..\bin`（也有 `..\usr\bin` 的）。Git 装到 D 盘 / 便携目录时，这一级比什么都准。
  for (const candidate of bashNextToGit(env)) if (exists(candidate)) return candidate;

  // 3. PATH：手工装到别处 / MSYS2 / nix 之类，`where bash` 找得到就用绝对路径交给 pi。
  //    **但要排除 WSL**：`C:\Windows\System32\bash.exe` 与商店执行别名都在 PATH 上。
  const onPath = resolveExecutable("bash", env);
  if (path.isAbsolute(onPath) && exists(onPath) && !isWslBash(onPath)) return onPath;

  // 4. 有界扫描：上面都没命中，就在常见根目录下找一层 `<dir>\bin\bash.exe` / `<dir>\usr\bin\bash.exe`。
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"), env.LOCALAPPDATA, env.SystemDrive, env.USERPROFILE && path.join(env.USERPROFILE, "scoop", "apps")].filter((root): root is string => !!root);
  for (const root of roots) {
    for (const name of list(root)) {
      for (const tail of [["bin", "bash.exe"], ["usr", "bin", "bash.exe"]]) {
        const candidate = path.join(root, name, ...tail);
        if (exists(candidate) && !isWslBash(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/**
 * 这个候选是不是 WSL 的 `bash.exe`——WSL 的启动器，不是能跑 bash 语法的 shell。
 *
 * 微软两个落点都叫 `bash.exe`：`%SystemRoot%\System32\bash.exe`（旧版遗留，长年在 PATH 上，`where bash`
 * 第一条就是它）和商店执行别名 `…\Microsoft\WindowsApps\bash.exe`。它们的**行为**是起一台 Linux 虚拟机
 * 再把你给的命令行原样塞进去：`C:\` 路径全失效，每条命令多一次虚拟机启动，慢得没有意义。
 *
 * 只按位置判定：目录名是 `System32` / `SysWOW64`，或路径里含 `WindowsApps`（商店包目录）。不按文件大小、
 * 不按版本探测——那些都要真跑一次才知道，而这里每次会话创建都会调用。
 */
export function isWslBash(candidate: string): boolean {
  const parts = candidate.split(/[\\/]+/).filter(Boolean).map((part) => part.toLowerCase());
  parts.pop(); // 去掉 `bash.exe` 本身，只看目录
  const parent = parts[parts.length - 1];
  if (parent === "system32" || parent === "syswow64") return true;
  return parts.includes("windowsapps");
}

/**
 * PATH 上的 `git.exe` 所在 Git 安装里，可能存在的 Git Bash。
 *
 * 安装器只把 `Git\cmd`（仅 `git.exe`）放进 PATH，`bash.exe` 在家目录同级的 `bin`（`usr\bin` 是老机器）
 * 里。所以找 `git.exe` 再往上走最多两层、拼 `bin\bash.exe` 与 `usr\bin\bash.exe`——多走一层是因为
 * `Git\mingw64\bin\git.exe` 这种布局也见过。层级有界，最多 6 次 `exists`。
 */
function bashNextToGit(env: NodeJS.ProcessEnv): string[] {
  const git = resolveExecutable("git", env);
  if (!path.isAbsolute(git)) return [];
  const out: string[] = [];
  let dir = path.dirname(git);
  for (let level = 0; level < 2; level += 1) {
    out.push(path.join(dir, "bin", "bash.exe"), path.join(dir, "usr", "bin", "bash.exe"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** 列目录，读不到就当空的（扫描是尽力而为，不该让会话创建失败）。 */
function listDir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * 本机的 PowerShell。
 *
 * Windows 从 Vista 起必然带 Windows PowerShell（`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`），
 * 但 pi 只用 `where powershell.exe` 查 PATH——PATH 被裁剪过的机器（精简系统、被别的安装器改坏、从受限
 * 环境启动）就查不到，于是"没有 bash 的退路"也一起没了，会话彻底不能执行命令。这里按 pwsh 7 → 系统自带
 * 的顺序把绝对路径找出来，交给调用方按需补进 PATH。
 */
export function findPowerShell(env: NodeJS.ProcessEnv = process.env, exists: (candidate: string) => boolean = existsSync): string | undefined {
  const candidates: string[] = [];
  for (const base of [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]]) {
    if (!base) continue;
    candidates.push(path.join(base, "PowerShell", "7", "pwsh.exe"), path.join(base, "PowerShell", "7-preview", "pwsh.exe"));
  }
  for (const root of [env.SystemRoot, env.windir, env.SystemDrive && path.join(env.SystemDrive, "Windows")]) {
    if (root) candidates.push(path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  }
  for (const candidate of candidates) if (exists(candidate)) return candidate;
  for (const name of ["pwsh", "powershell"]) {
    const onPath = resolveExecutable(name, env);
    if (path.isAbsolute(onPath) && exists(onPath)) return onPath;
  }
  return undefined;
}

/**
 * API Key 落盘前用 **DPAPI**（`CryptProtectData`）封存，绑定当前用户——文件被复制到别的账户或别的
 * 机器也解不开。
 *
 * 只能借 PowerShell 调：Node 没有内置 DPAPI，而我们不引原生模块。三个实测踩到的坑：
 *  1. **PS 5.1 要先加载程序集**（PS7 内置）：`[Security.Cryptography.ProtectedData]` 属于
 *     `System.Security`，不 `Add-Type` 就 "Unable to find type"——那样 `seal` 会返回 undefined，
 *     静默退化成明文，也就是"看起来修了、实际没修"。`-ErrorAction SilentlyContinue` 让这句在 PS7 上无害。
 *  2. **密钥走环境变量**，不拼进命令行：既免转义，也不让它在进程列表里露出来。
 *  3. **输出一律 base64**：子进程 stdout 走的是 OEM 代码页（如 GBK），非 ASCII 的 Key 会在管道上被
 *     二次解码弄坏——返回 base64（纯 ASCII）就与代码页无关。解封回来的也要再转一次 base64。
 */
const SECRET_PREFIX = "win32:";
const PRELUDE = "Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue; ";
const SEAL_PS = `${PRELUDE}[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($env:PROTO_SECRET), $null, 'CurrentUser'))`;
const OPEN_PS = `${PRELUDE}[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:PROTO_SECRET), $null, 'CurrentUser'))))`;

function powershellSecret(script: string, secret: string): string | undefined {
  try {
    const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, PROTO_SECRET: secret },
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    const value = typeof result.stdout === "string" ? result.stdout.trim() : "";
    return result.status === 0 && value ? value : undefined;
  } catch {
    return undefined;
  }
}

const secretProtector: SecretProtector = {
  // 认**任何平台**的封存形状（见 secret-format.ts）：别的平台封存的值要判成"解不开"而不是"明文 Key"。
  isSealed: (value) => SEALED_VALUE_RE.test(value),
  seal(plain) {
    if (!plain) return undefined;
    const sealed = powershellSecret(SEAL_PS, plain);
    return sealed ? `${SECRET_PREFIX}${sealed}` : undefined;
  },
  open(sealed) {
    if (!sealed.startsWith(SECRET_PREFIX)) return undefined;
    const base64 = powershellSecret(OPEN_PS, sealed.slice(SECRET_PREFIX.length));
    if (base64 === undefined) return undefined;
    try {
      return Buffer.from(base64, "base64").toString("utf8");
    } catch {
      return undefined;
    }
  },
};

export const platform: PlatformLayer = {
  id: "win32",

  killTree,

  resolveExecutable,

  cliInvocation(command: string): CliInvocation {
    return resolveCliInvocation(command);
  },

  childSpawnOptions() {
    // windowsHide：否则每起一个子进程都会闪一个黑框。
    return { windowsHide: true };
  },

  childEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env = { ...(base ?? process.env) };
    // 让 Python 系工具也按 UTF-8 输出，减少 cp936 乱码面。
    env.PYTHONUTF8 = env.PYTHONUTF8 ?? "1";
    env.PYTHONIOENCODING = env.PYTHONIOENCODING ?? "utf-8";
    return env;
  },

  decodeOutput(buffer: Buffer): string {
    return buffer.toString("utf8");
  },

  dataHome(env: NodeJS.ProcessEnv = process.env): string {
    const base = env.LOCALAPPDATA ?? path.join(env.USERPROFILE ?? ".", "AppData", "Local");
    return path.join(base, "ProtoAgent");
  },

  fileNamePolicy: winFileNamePolicy,

  shellCommand,

  quoteShellArg,

  /**
   * 每次读都重新探测：agent 自己用 PowerShell 装了 Git 之后，**新建**的会话立刻能走 bash，不必重启平台。
   * 有 bash 就只给 bash（agent 资产里的命令都是 bash 语法）；一个都没有才退到 PowerShell。
   */
  get piShell(): PiShellFacts {
    const bashPath = findGitBash();
    return bashPath ? { bashPath, providePowerShell: false } : { providePowerShell: true, powerShellPath: findPowerShell() };
  },

  secretProtector,
};
