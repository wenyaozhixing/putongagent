import type { ChildProcess } from "node:child_process";

export type PlatformId = "win32" | "darwin" | "linux";

/**
 * 「会破坏一行/一段结构」的字符：控制符（含换行、制表）、格式符（零宽、双向覆盖）、
 * 行/段分隔符（U+2028/2029 能让行锚点解析认为换行）、以及反引号。
 *
 * 名字与描述都会被原样插进每轮的身份提示段（`session/injection.ts`，代码段包裹 + 一行一条），
 * 一个换行就能在里面多出一条 `- 事实：…`。所以这条口径由平台层共享，身份名 / 显示名 / 描述
 * 三处用同一份，避免「显示名拦了 C0、身份名什么都没拦」这种半拉子。
 */
export const BREAKING_TEXT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]/u;


/** 该平台对"一个文件/目录名"的合法性口径。 */
export interface FileNamePolicy {
  /** 这个名字能否直接做单个文件名 / 目录名（不含路径分隔符）。 */
  isValidName(name: string): boolean;
  /** 把任意字符串净化成该平台合法的单个文件名（不改长度、不保证保留扩展名）。 */
  sanitize(name: string): string;
}

/** 起子进程时按平台附加的选项。 */
export interface SpawnFlags {
  detached?: boolean;
  windowsHide?: boolean;
}

/** `shellCommand` 的返回：用哪个 shell、带什么参数跑一段命令。 */
export interface ShellInvocation {
  command: string;
  args: string[];
}

/**
 * 一条 CLI 的 spawn 形态：起哪个可执行文件、前面先垫什么参数。
 *
 * Windows 上 npm 全局安装的 `foo` 是 `foo.cmd` 垫片——`spawn("foo", ..., {shell:false})` 既不会按
 * `PATHEXT` 找到它，拿到 `.cmd` 也不会执行（Node 直接拒绝）。所以把"读垫片、找真正的 JS 入口、改用
 * `process.execPath` 起"这套收回平台层，而不是每个 adapter 各写一遍。POSIX 恒为
 * `{ command: name, prefixArgs: [] }`，与不解析时完全一致。
 */
export interface CliInvocation {
  /** 交给 `spawn` / `execFile` 的可执行文件。仍是原命令名 = 没找到，让 spawn 报 ENOENT。 */
  command: string;
  /** 垫在真实参数之前的参数（Windows 垫片：真正的 JS 入口路径）。 */
  prefixArgs: string[];
}

/**
 * 交给 Pi SDK 会话的 shell 事实：命令走哪个 shell，以及有没有第二条通道。
 *
 * 为什么要平台来算：pi 的 `bash` 工具只在 `%ProgramFiles%\Git\bin` 和 `PATH` 上找 bash——用户级安装
 * 的 Git（`%LOCALAPPDATA%\Programs\Git`，安装器"仅为当前用户"时的默认落点）它看不见；而平台给 pi
 * 的 settings 是内存态，会话也读不到用户自己写的 `shellPath`。两边都不管，结果就是"装了 Git，agent
 * 依然一条命令都跑不了"。这里由平台把 bash 找出来，用 `shellPath` 明确交过去。
 *
 * `providePowerShell` 是那条退路：一个 bash 都找不到时（机器上就没装 Git），启用 pi 自带的
 * `powershell` 工具（只在原生 Windows 进程下存在），会话才不至于完全没有执行命令的能力——否则
 * 连"用命令装 Git"都做不到，用户没有自救路径。其余平台恒 false：pi 的 bash 工具在那里不会遇到
 * "找不到 shell"。
 */
export interface PiShellFacts {
  /** 交给 pi 的 `shellPath`（平台找到的 bash 绝对路径）；没找到就不传，由 pi 自己再找一遍。 */
  readonly bashPath?: string;
  /** 是否给 pi SDK 会话启用 `powershell` 工具（Windows：bash 可能整台机器都没有）。 */
  readonly providePowerShell: boolean;
  /**
   * 平台找到的 PowerShell 绝对路径——只在走 PowerShell 兜底时给出。
   *
   * pi 的 `powershell` 工具内部只用 `where powershell.exe` / `where pwsh.exe` 查 PATH，而系统自带的那份
   * 恒在 `%SystemRoot%\System32\WindowsPowerShell\v1.0\`：PATH 被裁剪过的机器就查不到，兜底也跟着失效。
   * 调用方据此把它的目录补进 PATH，让 pi 自己那次查找成功。
   */
  readonly powerShellPath?: string;
}

/**
 * 把凭据封存成"可以落盘"的字符串。
 *
 * 存在的意义：模型连接里的 API Key 是可计费凭据，明文写在用户目录下，任何能读该目录的进程/备份/
 * 同步都能直接拿走。封存要绑**当前用户**（Windows 的 DPAPI 就是），所以只有平台层知道怎么做。
 *
 * `seal` 返回 `undefined` 表示本平台没有可用的保护器——调用方据此降级（明文 + 收紧文件权限）并记档，
 * 而不是静默地假装保护了。
 */
export interface SecretProtector {
  /**
   * 这个落盘值是不是**本平台**封存的。
   *
   * 由各平台自己判断（认自己的前缀/格式），而不是让调用方硬编码一张前缀表——否则改一次前缀就两边
   * 悄悄不一致：要么把封存值当明文（永不迁移），要么把明文当封存值（解不开）。
   * 判断要**收紧**：明文恰好长得像封存值时必须判 false，否则那个 Key 会被当成"解不开的封存值"。
   */
  isSealed(value: string): boolean;
  seal(plain: string): string | undefined;
  open(sealed: string): string | undefined;
}

/**
 * 平台层：核心与操作系统之间**唯一**的接触面，只做"跟 OS 说话"，不含任何业务。
 * 核心不得出现 `process.platform`，也不得直接 import 本目录以外的平台文件——只经 `platforms/index.ts`。
 */
/**
 * 脚本入口（`.js` / `.cjs` / `.mjs`）不能直接 spawn：要靠 shebang + 执行位才行，而这两样在「从包里拷出来
 * 的文件」「FAT 盘」「Windows（没有执行位概念）」上随时会缺。两个平台层的 `cliInvocation` 共用这一份判断，
 * 统一换成「本机 node + 脚本路径」——随包 dsh 的入口正好是 `vendor/dsh/.../lib/bin.js`。
 */
export const SCRIPT_ENTRY_RE = /\.(js|cjs|mjs)$/i;

export interface PlatformLayer {
  readonly id: PlatformId;

  /** 终止进程**及其全部后代**。POSIX 靠进程组，Windows 靠 `taskkill /T`。也接受裸 pid（启停脚本用）。 */
  killTree(target: ChildProcess | number, signal?: NodeJS.Signals): void;

  /** 命令名 → 可执行路径。Windows 上要补 npm 装的 `.cmd` / `.exe` 垫片。 */
  resolveExecutable(command: string): string;

  /**
   * 命令名 → 可直接 spawn 的形态（见 {@link CliInvocation}）。
   *
   * `resolveExecutable` 只解决"找得到"，不解决"跑得起来"：Windows 上拿到 `foo.cmd` 之后还是得先
   * 读垫片、换成 node 起 JS 入口。所有起外部 CLI 的 adapter 都走这里，不再自己判断 `shell`。
   */
  cliInvocation(command: string): CliInvocation;

  /** 起子进程时附加的选项（POSIX 要 `detached` 才能成组，Windows 要 `windowsHide`）。 */
  childSpawnOptions(): SpawnFlags;

  /** 子进程环境（Windows 补控制台编码，避免 cp936 乱码）。 */
  childEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;

  /** 子进程输出字节 → 字符串。 */
  decodeOutput(buffer: Buffer): string;

  /** 用户级可写数据目录（agents / runtime / model-connections.json 挂它下面）。 */
  dataHome(env?: NodeJS.ProcessEnv): string;

  readonly fileNamePolicy: FileNamePolicy;

  /** 用哪个 shell 跑一段命令。Windows 是 `cmd.exe`，语义与 POSIX 不同。 */
  shellCommand(command: string): ShellInvocation;

  /**
   * 把一个参数拼成「交给 {@link shellCommand} 执行时仍是它本身」的字面量——**只在这里写引号规则**。
   *
   * 为什么必须有这一条：平台把命令拼成**一个字符串**交给 shell（`/bin/sh -c` 或 `cmd.exe /d /s /c`），
   * 两边的引号语义完全不同——POSIX 认 `'…'`，`cmd` 只认 `"…"`。2026-11-10 实测：派活命令按 POSIX 拼了
   * 单引号，Windows 上 `cmd` 把它当普通字符，路径与正文都解析不出来，191 次派活一次都没起来。
   * 所以「引号」和「用哪个 shell」必须成对由平台层给，调用方不得自己 `'${x}'`。
   *
   * 边界（写清楚，避免被当成万能的）：只保证**单个参数**往返一致，不承诺在参数里塞换行或 shell 语法；
   * 需要传多行长文本（任务正文、提示词）就不要拼命令行——落盘传路径（见 `peer/service.ts` 的 `--prompt-file`）。
   */
  quoteShellArg(value: string): string;

  /** Pi SDK 会话的 shell 事实（见 {@link PiShellFacts}）。只有 Windows 会缺 bash。 */
  readonly piShell: PiShellFacts;

  /** 凭据封存（见 {@link SecretProtector}）。没有可用保护器的平台返回一个 `seal` 恒为 undefined 的实现。 */
  readonly secretProtector: SecretProtector;
}
