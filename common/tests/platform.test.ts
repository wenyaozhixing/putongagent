import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { platformDir, platformFor } from "../../platforms/index.js";
import { findGitBash, findPowerShell, isWslBash, resolveCliInvocation, windowsShimInvocation } from "../../platforms/windows/os.js";

const env = { HOME: "/home/u", USERPROFILE: "C:/Users/u", LOCALAPPDATA: "C:/Users/u/AppData/Local" };

describe("platform layer", () => {
  it("resolves a per-OS data home", () => {
    expect(platformFor("linux").dataHome(env)).toBe("/home/u/.local/share/proto-agent");
    expect(platformFor("linux").dataHome({ ...env, XDG_DATA_HOME: "/xdg" })).toBe("/xdg/proto-agent");
    expect(platformFor("darwin").dataHome(env)).toBe("/home/u/Library/Application Support/ProtoAgent");
    expect(platformFor("win32").dataHome(env)).toBe("C:/Users/u/AppData/Local/ProtoAgent");
  });

  it("uses the platform's own shell", () => {
    expect(platformFor("linux").shellCommand("echo hi").command).toBe("/bin/sh");
    expect(platformFor("win32").shellCommand("echo hi").command).toBe("cmd.exe");
  });

  /**
   * 引号由平台层给，调用方不许自己拼。
   *
   * 为什么锁这条：2026-11-10 Windows 上派活 191 次全秒退——命令拼的是 POSIX 单引号，而它是交给
   * `cmd.exe /d /s /c` 跑的。两个平台各自能"还原成原参数"才算对，正是这两条断言。
   */
  it("quotes a shell argument the way its own shell reads it", () => {
    const posix = platformFor("linux").quoteShellArg;
    // 安全字符原样，不含多余引号。
    expect(posix("abc-1_2.mjs")).toBe("abc-1_2.mjs");
    // 空格 / 单引号：POSIX 用单引号包裹，内部单引号写成 '''。
    expect(posix("/a b/c")).toBe("'/a b/c'");
    expect(posix("it's")).toBe(`'it'\\''s'`);
    // 空串也必须是个字面量，不能塌成什么都没有。
    expect(posix("")).toBe("''");

    const win = platformFor("win32").quoteShellArg;
    // Windows 只认双引号。
    expect(win("abc-1_2.mjs")).toBe("abc-1_2.mjs");
    expect(win("E:/Program Files/ProtoAgent/node.exe")).toBe('"E:/Program Files/ProtoAgent/node.exe"');
    // 反斜杠只在收尾引号前成倍（否则会吞掉收尾引号）。
    expect(win("C:\\a b\\")).toBe('"C:\\a b\\\\"');
    expect(win("a&b")).toBe('"a&b"');
    expect(win("")).toBe('""');
    // `%` 与 `"` 是 cmd 表达不了的：宁可抛错，也不要拼出一条会被二次解释的命令
    // （`"%TEMP%"` 会展开成真实路径，`a"&b` 会被拆成两条命令）。
    expect(() => win("%TEMP%")).toThrow(/无法安全传给 cmd/);
    expect(() => win('a"&b')).toThrow(/无法安全传给 cmd/);
  });

  it("keeps POSIX name rules permissive and Windows rules strict", () => {
    const posix = platformFor("linux").fileNamePolicy;
    const win = platformFor("win32").fileNamePolicy;
    // `a:b` 在 POSIX 合法，在 Windows 非法。
    expect(posix.isValidName("a:b")).toBe(true);
    expect(win.isValidName("a:b")).toBe(false);
    // 保留名与结尾点 / 空格。
    expect(win.isValidName("CON")).toBe(false);
    expect(win.isValidName("nul.txt")).toBe(false);
    expect(win.isValidName("trailing.")).toBe(false);
    // 两边都拒绝路径分隔符与空名。
    for (const p of [posix, win]) {
      expect(p.isValidName("a/b")).toBe(false);
      expect(p.isValidName("")).toBe(false);
      expect(p.isValidName("..")).toBe(false);
    }
  });

  it("sanitizes platform-illegal characters", () => {
    expect(platformFor("win32").fileNamePolicy.sanitize('a<b>c:d"e')).toBe("a_b_c_d_e");
    expect(platformFor("linux").fileNamePolicy.sanitize("a/b\\c")).toBe("a_b_c");
  });

  it("only rewrites the executable name on Windows", () => {
    // Linux 原样交给 PATH 查找；Windows 见到扩展名也原样。
    expect(platformFor("linux").resolveExecutable("git")).toBe("git");
    expect(platformFor("win32").resolveExecutable("thing.cmd")).toBe("thing.cmd");
  });
});


/**
 * 起外部 CLI 时的"跑得起来"（16 §20.5⑤/B1）。npm 在 Windows 上给全局包留 `foo.cmd` 垫片；Node 的
 * `spawn("foo", …, {shell:false})` 既不会按 `PATHEXT` 找到它，拿到 `.cmd` 也不会执行。平台层把垫片解成
 * "本机 node + 真 JS 入口"，所有 adapter 统一走 `cliInvocation`，谁都不用自己判断 `shell`。
 */
describe("cli invocation (Windows npm .cmd shim)", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("is a no-op on POSIX — the command name goes to spawn unchanged", () => {
    for (const id of ["linux", "darwin"] as const) {
      expect(platformFor(id).cliInvocation("opencode")).toEqual({ command: "opencode", prefixArgs: [] });
    }
  });

  it("runs a script entry through node on both platforms — a `.js` cannot be spawned as-is", () => {
    // 随包 dsh 的入口就是 `vendor/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`：
    // Windows 没有执行位（ENOENT），POSIX 少了执行位也一样（EACCES）；靠 shell 的文件关联跑它更不行。
    const bin = "/opt/pa/vendor/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js";
    for (const id of ["linux", "darwin", "win32"] as const) {
      expect(platformFor(id).cliInvocation(bin)).toEqual({ command: process.execPath, prefixArgs: [bin] });
    }
    expect(platformFor("win32").cliInvocation("C:\\pa\\vendor\\dsh\\lib\\bin.mjs")).toEqual({ command: process.execPath, prefixArgs: ["C:\\pa\\vendor\\dsh\\lib\\bin.mjs"] });
  });

  it("sends an already-resolved executable straight to spawn", () => {
    expect(platformFor("win32").cliInvocation("C:/tools/codex.exe")).toEqual({ command: "C:/tools/codex.exe", prefixArgs: [] });
  });

  it("reads a real .cmd on disk and swaps it for node + the JS entry", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "shim-test-"));
    roots.push(root);
    const shim = path.join(root, "opencode.cmd");
    // npm 生成的垫片形状：真入口写在 `%dp0%\…js` 里（`dp0` 后带尾斜杠）。
    await writeFile(shim, '@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*\r\n', "utf8");

    const invocation = platformFor("win32").cliInvocation(shim);
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.prefixArgs).toEqual([path.join(root, "node_modules\\opencode-ai\\bin\\opencode.js")]);
  });

  it("runs an extension-less node script through node — `bin\\dsh` is not a PE file", async () => {
    // 真实故障：设置 → 运行时里填的是 DSH 的 `bin\dsh`（无扩展名，首行 `#!/usr/bin/env node`）。
    // `CreateProcess` 只认 PE，交给它一个文本文件只得到 `ERROR_BAD_EXE_FORMAT`，界面上就是一句
    // 裸的 `spawn EFTYPE`——既不说是哪个文件，也不说这个值是用户填的。
    const root = await mkdtemp(path.join(os.tmpdir(), "shebang-test-"));
    roots.push(root);
    const script = path.join(root, "dsh");
    await writeFile(script, "#!/usr/bin/env node\nconsole.log('dsh');\n", "utf8");
    expect(resolveCliInvocation(script, env)).toEqual({ command: process.execPath, prefixArgs: [script] });
    // 无扩展名的**原生二进制**（首行不是 `#!`）仍然原样交给 spawn：不能把所有没后缀的都当脚本。
    const binary = path.join(root, "dsh-native");
    await writeFile(binary, "MZ\u0000\u0000binary", "utf8");
    expect(resolveCliInvocation(binary, env)).toEqual({ command: binary, prefixArgs: [] });
  });

  it("swaps a shim that forwards to a native .exe for the .exe itself", async () => {
    // `bin` 是二进制的包（例如 `@anthropic-ai/claude-code` 2.x 的 `bin/claude.exe`）：`cmd-shim` 没有
    // shebang 可读，垫片就退化成一行直接转发给 exe。旧逻辑只认 `.js/.mjs`，于是整个垫片判成"解不开"。
    const root = await mkdtemp(path.join(os.tmpdir(), "shim-exe-test-"));
    roots.push(root);
    const shim = path.join(root, "claude.cmd");
    await writeFile(shim, '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n', "utf8");

    const exe = path.join(root, "node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe");
    expect(platformFor("win32").cliInvocation(shim)).toEqual({ command: exe, prefixArgs: [] });
  });

  it("does not mistake the node probe in a JS shim for the target program", async () => {
    // 带 shebang 的垫片里也有 `%dp0%\node.exe`（`_prog` 的探测分支）：它是"用哪个 node 起"。
    const root = await mkdtemp(path.join(os.tmpdir(), "shim-node-probe-test-"));
    roots.push(root);
    const shim = path.join(root, "opencode.cmd");
    await writeFile(shim, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*\r\n', "utf8");

    const invocation = platformFor("win32").cliInvocation(shim);
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.prefixArgs).toEqual([path.join(root, "node_modules\\opencode-ai\\bin\\opencode.js")]);
  });

  it("falls back to `cmd.exe /c` for a shim it cannot parse, since Node cannot spawn a `.cmd` at all", () => {
    const shim = path.join(os.tmpdir(), "nope.cmd");
    expect(windowsShimInvocation(shim, () => undefined)).toBeUndefined();
    // DSH 桌面版自带的 `dsh.cmd`（`%~dp0..\` + Electron-as-node）就是这种垫片：读不出 JS 入口，
    // 但 `cmd /c` 能起它。直接 spawn 垫片只会得到 EINVAL。
    expect(platformFor("win32").cliInvocation(shim)).toEqual({ command: "cmd.exe", prefixArgs: ["/c", shim] });
  });

  it("reads a shim it only found by resolving a BARE name on PATH", async () => {
    // 这才是用户机器上的真实情形：`opencode`、`claude` 是 npm 全局装的，PATH 上只有 `opencode.cmd`；
    // adapter 给的是裸名。解析出路径后不读垫片，Node 就会 `spawn EINVAL`。
    const root = await mkdtemp(path.join(os.tmpdir(), "shim-path-test-"));
    roots.push(root);
    const bin = path.join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "opencode.cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*\r\n', "utf8");

    // PATHEXT 小写：真实的 Windows 查找是不分大小写的，那由文件系统负责；这里是 Linux 上的测试。
    const invocation = resolveCliInvocation("opencode", { PATH: bin, PATHEXT: ".cmd" });
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.prefixArgs).toEqual([path.join(bin, "node_modules\\opencode-ai\\bin\\opencode.js")]);
  });

  it("passes a bare name's `.exe` through, and leaves an unfindable name to spawn", () => {
    const root = path.join(os.tmpdir(), "definitely-not-on-path");
    expect(resolveCliInvocation("opencode", { PATH: root, PATHEXT: ".EXE" })).toEqual({ command: "opencode", prefixArgs: [] });
  });
});

/**
 * Windows 上的 `piShell`：pi 的 `bash` 工具只搜 `%ProgramFiles%\Git\bin` 与 `PATH`，而 Git for
 * Windows 把 `Git\cmd`（没有 bash.exe）放进 PATH、把"仅为当前用户"的安装放进
 * `%LOCALAPPDATA%\Programs\Git`。平台把这些落点补齐，一个都找不到时交给 PowerShell 兜底——两种情况下
 * 会话都能执行命令。
 */
describe("pi shell facts", () => {
  // 路径用正斜杠：`path.join` 在跑测试的 Linux 上就是这个分隔符，而 Windows 上两种都合法。
  const env = { ProgramFiles: "C:/PF", "ProgramFiles(x86)": "C:/PF86", SystemDrive: "C:", SystemRoot: "C:/Windows", LOCALAPPDATA: "C:/Users/u/AppData/Local", USERPROFILE: "C:/Users/u", PATH: "" };
  const onlyBashAt = (present: string) => (candidate: string) => candidate === present;
  const nothing = () => false;
  const userLevel = "C:/Users/u/AppData/Local/Programs/Git/bin/bash.exe";

  it("finds the Git installs pi does not search, machine-wide first", () => {
    expect(findGitBash(env, onlyBashAt("C:/PF/Git/bin/bash.exe"), () => [])).toBe("C:/PF/Git/bin/bash.exe");
    expect(findGitBash(env, onlyBashAt("C:/PF86/Git/bin/bash.exe"), () => [])).toBe("C:/PF86/Git/bin/bash.exe");
    expect(findGitBash(env, onlyBashAt("C:/Users/u/AppData/Local/Git/bin/bash.exe"), () => [])).toBe("C:/Users/u/AppData/Local/Git/bin/bash.exe");
    expect(findGitBash(env, onlyBashAt("C:/Users/u/scoop/apps/git/current/bin/bash.exe"), () => [])).toBe("C:/Users/u/scoop/apps/git/current/bin/bash.exe");
  });

  it("finds a per-user Git, which is where the installer actually puts it", () => {
    // `%LOCALAPPDATA%\Programs\Git`：少了 `Programs\` 就是本机“装了 Git 却判成没 bash”的真因。
    expect(findGitBash(env, onlyBashAt(userLevel), () => [])).toBe(userLevel);
    expect(findGitBash(env, onlyBashAt("C:/msys64/usr/bin/bash.exe"), () => [])).toBe("C:/msys64/usr/bin/bash.exe");
    expect(findGitBash(env, onlyBashAt("C:/cygwin64/bin/bash.exe"), () => [])).toBe("C:/cygwin64/bin/bash.exe");
  });

  it("takes bash off PATH when it is there", async () => {
    // PATH 那一级用真的 `resolveExecutable`（与生产同一条），所以要一个真实存在的文件。
    const dir = await mkdtemp(path.join(os.tmpdir(), "pi-path-"));
    try {
      const onPath = path.join(dir, "bash.exe");
      await writeFile(onPath, "");
      expect(findGitBash({ ...env, PATH: dir, PATHEXT: ".exe" }, undefined, () => [])).toBe(onPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scans one level down for installs the fixed list cannot know about", () => {
    // 装到 D 盘 / 被改过路径的：只要在常见根目录下叫 `*\bin\bash.exe` 或 `*\usr\bin\bash.exe` 就能找到。
    const moved = "C:/PF/SomeGit/bin/bash.exe";
    expect(findGitBash(env, onlyBashAt(moved), (dir) => (dir === "C:/PF" ? ["SomeGit"] : []))).toBe(moved);
    expect(findGitBash(env, onlyBashAt("C:/msys64/usr/bin/bash.exe"), (dir) => (dir === "C:" ? ["msys64"] : []))).toBe("C:/msys64/usr/bin/bash.exe");
    // 扫描读不到目录（不存在、没权限）就当空的，不该抛。
    expect(findGitBash(env, nothing)).toBeUndefined();
  });

  it("reports no bash so the session can fall back to PowerShell", () => {
    expect(findGitBash(env, nothing, () => [])).toBeUndefined();
  });

  it("refuses WSL's bash, which launches Linux instead of running a shell", () => {
    // 两个落点都叫 `bash.exe`，但行为是起一台 Linux 虚拟机：`C:\` 路径全废，每条命令多一次启动。
    expect(isWslBash("C:/Windows/System32/bash.exe")).toBe(true);
    expect(isWslBash("c:\\windows\\system32\\BASH.EXE")).toBe(true);
    expect(isWslBash("C:/Users/u/AppData/Local/Microsoft/WindowsApps/bash.exe")).toBe(true);
    // 真的 Git Bash / MSYS2 / Cygwin 不能被误判，否则这台机器白装了。
    expect(isWslBash("C:/PF/Git/bin/bash.exe")).toBe(false);
    expect(isWslBash("C:/msys64/usr/bin/bash.exe")).toBe(false);
    expect(isWslBash("C:/cygwin64/bin/bash.exe")).toBe(false);
  });

  it("ignores a WSL bash on PATH, so piShell falls back to PowerShell instead", async () => {
    // 目录真的叫 `System32`：`where bash` 第一条就是它，这里必须判成"没有 bash"。
    const dir = await mkdtemp(path.join(os.tmpdir(), "pi-wsl-"));
    const system32 = path.join(dir, "Windows", "System32");
    await mkdir(system32, { recursive: true });
    await writeFile(path.join(system32, "bash.exe"), "");
    try {
      expect(findGitBash({ ...env, PATH: system32, PATHEXT: ".exe" }, nothing, () => [])).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("derives Git Bash from the git.exe on PATH — the only thing the installer puts there", async () => {
    // 装到 D 盘 / 便携目录的 Git：上面的已知落点和扫描根目录都碰不到，但 PATH 上有 `…\Git\cmd\git.exe`。
    const dir = await mkdtemp(path.join(os.tmpdir(), "pi-git-"));
    const cmd = path.join(dir, "cmd");
    const system32 = path.join(dir, "Windows", "System32");
    await mkdir(cmd, { recursive: true });
    await mkdir(system32, { recursive: true });
    await writeFile(path.join(cmd, "git.exe"), "");
    await writeFile(path.join(system32, "bash.exe"), ""); // WSL，同时摆在 PATH 上
    const bash = path.join(dir, "bin", "bash.exe");
    const pathOnBoth = [cmd, system32].join(path.delimiter);
    try {
      // 反推在 PATH 之前：拿到真正的 Git Bash，而不是 WSL 启动器。
      expect(findGitBash({ ...env, PATH: pathOnBoth, PATHEXT: ".exe" }, onlyBashAt(bash), () => [])).toBe(bash);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("finds PowerShell even when PATH does not have it", async () => {
    // 系统自带的 Windows PowerShell 恒在 SystemRoot 下，与 PATH 无关。
    const system = "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    expect(findPowerShell(env, onlyBashAt(system))).toBe(system);
    expect(findPowerShell(env, onlyBashAt("C:/PF/PowerShell/7/pwsh.exe"))).toBe("C:/PF/PowerShell/7/pwsh.exe");
    expect(findPowerShell({ ...env, PATH: "/nonexistent" }, nothing)).toBeUndefined();
    // 只在 PATH 上有的那份（手工装的 pwsh）也能找到；同级用的是真的 resolveExecutable。
    const dir = await mkdtemp(path.join(os.tmpdir(), "pi-pwsh-"));
    try {
      const onPath = path.join(dir, "pwsh.exe");
      await writeFile(onPath, "");
      expect(findPowerShell({ ...env, PATH: dir, PATHEXT: ".exe" }, undefined)).toBe(onPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("hands POSIX platforms no shellPath and no PowerShell — they never lack a shell", () => {
    for (const id of ["linux", "darwin"] as const) {
      expect(platformFor(id).piShell).toEqual({ providePowerShell: false });
    }
  });

  it("keeps bash and PowerShell mutually exclusive, and never leaves Windows without one", () => {
    const win = platformFor("win32").piShell;
    expect(win.providePowerShell).toBe(win.bashPath === undefined);
    expect(win.providePowerShell || win.bashPath !== undefined).toBe(true);
    // 走叉路时要把 PowerShell 的位置也交出去，否则 pi 自己那次 `where` 在裁剪过 PATH 的机器上照样落空。
    if (win.providePowerShell) expect(win.powerShellPath === undefined || path.isAbsolute(win.powerShellPath)).toBe(true);
  });
});

/**
 * 目录名与 PlatformId 是两套命名（`windows` vs `win32`），**只在 linux 上恰好重合**——那个巧合曾让
 * 桌面壳在 Linux 上一直是对的，而 Windows / macOS 的包一装上就起不来：按 `platform.id` 拼
 * `dist/platforms/win32/...`，文件根本不存在，未处理的 rejection 又发生在建窗口之前，于是没有窗口、
 * 没有后端、也没有任何日志。壳已退役，但「目录名 ≠ id」这件事仍然只能有一个出处。
 */
describe("platformDir", () => {
  it("maps every platform id to a real source directory", () => {
    for (const id of ["linux", "darwin", "win32"] as const) {
      const dir = fileURLToPath(new URL(`../../platforms/${platformDir[id]}`, import.meta.url));
      expect(existsSync(dir), `${id} → ${platformDir[id]}`).toBe(true);
    }
  });
});
