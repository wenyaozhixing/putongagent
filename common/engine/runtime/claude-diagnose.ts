/**
 * `claude-acp` 的**结构化诊断**：把「这条通道为什么起不来」变成可读的几项事实，而不是一句
 * "Internal error"。
 *
 * ## 为什么需要它（真实故障）
 *
 * Windows 上一台机器的实际情形：驱动装好了、`claude` 也在 PATH 上（`Programs\ProtoAgent\claude.cmd`，
 * npm 生成的垫片，指向 `...\@anthropic-ai\claude-code\bin\claude.exe`），但平台没把那个 `.exe` 解出来
 * → `CLAUDE_CODE_EXECUTABLE` 没设 → 驱动自己去 SDK 的默认位置找（`@anthropic-ai/claude-agent-sdk-*`，
 * 因为 `--omit=optional` 根本没装）→ 找不到 → 新建会话直接 "Internal error"。
 *
 * 用户从界面上完全看不出是**哪一环**断了：登录？网络？代理？还是缺文件？当时是靠人肉在 VM 里
 * 一条条 `Get-Content` 摸出来的。这份诊断把那几个位置变成一次请求就能看清的清单：
 *
 * 1. **驱动**（`claude-agent-acp` 本体）在不在；
 * 2. 平台把 `claude` 认到了哪个文件、这个值是**设置里填的 / 启动变量 / PATH**；
 * 3. 那个 `claude` 是什么形态——脚本垫片、指向原生 exe 的垫片、还是原生 exe；解不开就是解不开；
 * 4. **真的跑一次** `--version`：垫片解析再漂亮也不算数，能起来才算（0.1.46 之前就是信了"文件存在"）；
 * 5. 平台最终会交给 SDK 的 `CLAUDE_CODE_EXECUTABLE` 是什么（`undefined` = 什么都没传，这才是现象本身）；
 * 6. SDK 自己的默认位置有没有东西（第 3 项——它决定"什么都没传"时的报错长什么样）；
 * 7. 一句话结论 + 能被一键应用的建议（如果有）。
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { platform, type CliInvocation } from "../../../platforms/index.js";
import { commandScanDirs, locateClaudeCommand, resolveRuntimeCommand, sourceLabel, type LocatedCommand, type RuntimeCommandOverrides } from "./commands.js";
import { findInstalledCommand, getInstallSpec } from "./provider-factory.js";
import { SDK_SCRIPT_EXTENSIONS, resolveSdkExecutable } from "./sdk-executable.js";

export type DiagnoseStatus = "ok" | "missing" | "broken" | "skipped";


export interface DiagnoseStep {
  /** 稳定的机器可读 id（`driver` / `claude` / `shim` / `version` / `env` / `sdkDefault`）。 */
  id: string;
  /** 人看的一行标签（界面/错误文案直接用）。 */
  label: string;
  status: DiagnoseStatus;
  /** 观察到的事实：具体路径、版本号、错误输出…… */
  detail: string;
  /** 这一环没通时该怎么办（一句话，别写成长篇）。 */
  hint?: string;
}

export interface RuntimeDiagnosis {
  runtime: string;
  /** 每一环都通 = `true`。`false` 只说明"照现在这样一定起不来"，不代表环境无药可救。 */
  ok: boolean;
  steps: DiagnoseStep[];
  /** 一句话结论（给界面、也可直接拼进报错）。 */
  summary: string;
}

/** 跑一次 `--version` 的结果（注入点：测试不真的起进程）。 */
export interface VersionProbe { ok: boolean; detail: string; }

export interface DiagnoseOptions {
  /** 运行时根（`<dataRoot>/runtime`）：`deps/` 在这里，`runtime-commands.json` 也在这里。 */
  runtimeRoot: string;
  commands?: RuntimeCommandOverrides;
  /** 文件是否存在的判定（测试注入）。 */
  exists?: (candidate: string) => boolean;
  /** 目录列举（测试注入）。 */
  list?: (dir: string) => string[];
  /** `--version` 探测（测试注入；入参是"平台会怎么起它"，不是裸命令名）。 */
  probe?: (invocation: CliInvocation) => Promise<VersionProbe>;
  /** 「平台会怎么起这条命令」的判定（默认 `platform.cliInvocation`；注入是为了在 Linux 上测 Windows 垫片）。 */
  invocation?: (command: string) => CliInvocation;
}

/**
 * 诊断 `claude-acp`。
 *
 * 只读不写：不装包、不改设置、不碰用户的 `claude`。要动手的事交给元智能体（见 `runtimeRepairPrompt`），
 * 这条诊断是它的**输入**。
 */
export async function diagnoseClaudeAcp(options: DiagnoseOptions): Promise<RuntimeDiagnosis> {
  const exists = options.exists ?? existsSync;
  const list = options.list ?? ((dir: string) => { try { return readdirSync(dir); } catch { return []; } });
  const probe = options.probe ?? probeVersion;
  const inspect = options.invocation ?? ((command: string) => platform.cliInvocation(command));
  const steps: DiagnoseStep[] = [];

  // 1. 驱动本体：设置 → 平台按需安装的那份 → 安装包预装的 → PATH。
  const spec = getInstallSpec("claude-acp");
  const driver = resolveRuntimeCommand(options.commands, "claude-acp", "RUNTIME_CLAUDE_ACP_COMMAND")
    ?? (spec ? findInstalledCommand(options.runtimeRoot, "claude-acp", spec) : undefined);
  steps.push(driver
    ? { id: "driver", label: "ACP 驱动（claude-agent-acp）", status: "ok", detail: driver }
    : {
      id: "driver",
      label: "ACP 驱动（claude-agent-acp）",
      status: "missing",
      detail: `设置里没填，${path.join(options.runtimeRoot, "deps", spec?.directory ?? "claude-acp")} 与 PATH 上都没有`,
      hint: "在「设置 → 运行时」点「接入」由平台安装它（装完即用，不用重启）。",
    });

  // 2. 平台认到的 `claude` 是哪一个文件、值从哪儿来。
  // 定位与运行时/安装前置条件共用 `locateClaudeCommand()`：PATH 之外还扫常见安装目录，
  // 三者扫的目录不同的话，就会出现“诊断说没装、接入却放行”的分叉。
  const claude = locateClaudeCommand(options.commands, exists);
  const configuredClaude = options.commands?.claude?.trim();
  steps.push(claude
    ? {
      id: "claude",
      label: "Claude Code 本体（`claude`）",
      status: "ok",
      detail: `${claude.command}（来源：${sourceLabel(claude.source)}）`,
    }
    : {
      id: "claude",
      label: "Claude Code 本体（`claude`）",
      status: "missing",
      detail: configuredClaude
        ? `设置里填的是 ${configuredClaude}，但那个文件不存在`
        : `「设置 → 运行时」没填，启动变量 RUNTIME_CLAUDE_COMMAND 没设，PATH 与常见安装目录里都没有 \`claude\`（扫过：${commandScanDirs().join("、")}）`,
      hint: "平台不替你装 Claude Code：装好它，或在「设置 → 运行时」填它的可执行文件绝对路径。",
    });

  // 3. 形态：脚本垫片 / 转发给原生 exe 的垫片 / 原生 exe / 解不开。
  let invocation: CliInvocation | undefined;
  if (claude) {
    try {
      invocation = inspect(claude.command);
    } catch {
      invocation = undefined;
    }
    const shape = describeShape(claude.command, invocation);
    steps.push({ id: "shim", label: "可启动形态（垫片 → 真实入口）", ...shape });
  } else {
    steps.push({ id: "shim", label: "可启动形态（垫片 → 真实入口）", status: "skipped", detail: "上一步没找到 `claude`，无从判断" });
  }

  // 4. 真跑一次 `--version`：文件存在、垫片解析得开都不算数。
  if (claude && invocation) {
    const probed = await probe(invocation);
    steps.push(probed.ok
      ? { id: "version", label: "`claude --version` 实跑", status: "ok", detail: probed.detail }
      : { id: "version", label: "`claude --version` 实跑", status: "broken", detail: probed.detail, hint: "文件在但起不来：多半是它依赖的 node/平台包缺了，或权限不对。先手工跑一次同一条命令看报错。" });
  } else {
    steps.push({ id: "version", label: "`claude --version` 实跑", status: "skipped", detail: "没有能起的 `claude`，跳过" });
  }

  // 5. 平台会交给 SDK 的 CLAUDE_CODE_EXECUTABLE —— 现象本身就在这一项。
  // 用**同一个** `inspect`：生产里它就是 `platform.cliInvocation`，诊断因此和运行时走同一条判定。
  const sdk = claude ? resolveSdkExecutable(claude.command, inspect) : {};
  steps.push(sdk.executable
    ? { id: "env", label: "交给驱动的 CLAUDE_CODE_EXECUTABLE", status: "ok", detail: `${sdk.executable}${sdk.pathPrefix ? `（PATH 前插 ${sdk.pathPrefix}）` : ""}` }
    : {
      id: "env",
      label: "交给驱动的 CLAUDE_CODE_EXECUTABLE",
      status: claude ? "broken" : "missing",
      detail: "**什么都没传**（`undefined`）——驱动只能自己去第 3 个位置找，找不到就报 “Internal error”",
      hint: claude ? "这就是根因：平台认到了 `claude`，但没能把它翻译成 SDK 能启动的形态。" : "先解决 `claude` 本体那一项。",
    });

  // 6. SDK 自己的默认位置（驱动在什么都拿不到时会去这里）。
  const depsRoots = [path.join(options.runtimeRoot, "deps", spec?.directory ?? "claude-acp")];
  const bundled = process.env.PROTO_AGENT_BUNDLED_DEPS?.trim();
  if (bundled) depsRoots.push(path.join(path.resolve(bundled), spec?.directory ?? "claude-acp"));
  const sdkDefault = sdkDefaultCandidates(depsRoots, exists, list);
  steps.push(sdkDefault.length > 0
    ? { id: "sdkDefault", label: "驱动自己的默认位置（SDK 可选包）", status: "ok", detail: sdkDefault.join("；") }
    : {
      id: "sdkDefault",
      label: "驱动自己的默认位置（SDK 可选包）",
      status: "missing",
      detail: `没有 @anthropic-ai/claude-agent-sdk-* 的平台包（安装时用了 --omit=optional）${depsRoots.length > 1 ? `，查过 ${depsRoots.join("、")}` : `，查过 ${depsRoots[0]}`}`,
      hint: "这条不是必须的：平台本来就用 CLAUDE_CODE_EXECUTABLE 指回用户自己的 `claude`。它只为解释\"什么都没传\"时驱动会去哪找。",
    });

  // `sdkDefault` 只解释现象：平台本来就把用户自己的 `claude` 传进去，不依赖 SDK 的平台包。
  const decisive = steps.filter((step) => step.id !== "sdkDefault");
  const ok = decisive.every((step) => step.status === "ok");
  const broken = decisive.find((step) => step.status === "broken" || step.status === "missing");
  return {
    runtime: "claude-acp",
    ok,
    steps,
    summary: ok
      ? "驱动、Claude 本体、启动形态、CLAUDE_CODE_EXECUTABLE 都通——这条通道应该能建会话。"
      : `卡在「${broken?.label ?? "未知环节"}」：${broken?.detail ?? ""}`,
  };
}

/**
 * 判「平台会怎么起它」——判据必须与 `resolveSdkExecutable()` **逐条一致**，否则诊断说"能起"、
 * 实际交给 SDK 的却还是空（那正是这次故障的形状：垫片解析是通的，翻译成 SDK 形态那一步漏了）。
 */
function describeShape(claudeCommand: string, invocation: CliInvocation | undefined): { status: DiagnoseStatus; detail: string; hint?: string } {
  if (!invocation) return { status: "broken", detail: `读不出 ${claudeCommand} 的启动形态`, hint: "在「设置 → 运行时」把 `claude` 直接指向真实可执行文件。" };
  const [first] = invocation.prefixArgs;
  // 垫片读不出来时平台会退回 `cmd.exe /c foo.cmd`：这一形态 SDK 吃不下（它把 .cmd 当原生二进制 spawn）。
  if (first === "/c" || first === "/C") {
    return { status: "broken", detail: `垫片内容不认识，只能退回 \`${invocation.command} /c ${claudeCommand}\`——SDK 不接受这种形态`, hint: "在「设置 → 运行时」把 `claude` 指向它真正调用的那个可执行文件（例如包目录里的 claude.exe）。" };
  }
  if (invocation.prefixArgs.length === 1 && path.isAbsolute(first!) && SDK_SCRIPT_EXTENSIONS.some((ext) => first!.endsWith(ext))) {
    return { status: "ok", detail: `npm 垫片 → 脚本入口 ${first}（平台用 node 起它）` };
  }
  if (invocation.prefixArgs.length === 0 && path.isAbsolute(invocation.command) && !/\.(cmd|bat)$/i.test(invocation.command)) {
    const forwarded = path.resolve(invocation.command) !== path.resolve(claudeCommand);
    return { status: "ok", detail: `${forwarded ? "垫片转发给原生可执行 → " : "原生可执行 → "}${invocation.command}` };
  }
  return { status: "broken", detail: `无法判定的启动形态：${JSON.stringify(invocation)}`, hint: "在「设置 → 运行时」填真实可执行文件的绝对路径。" };
}

/** 拼成一段能直接塞进报错/会话提示词的多行文字。 */
export function describeDiagnosis(diagnosis: RuntimeDiagnosis): string {
  return [
    `运行时诊断（${diagnosis.runtime}）：${diagnosis.summary}`,
    ...diagnosis.steps.map((step) => `${statusMark(step.status)} ${step.label}：${step.detail}${step.hint ? `\n    → ${step.hint}` : ""}`),
  ].join("\n");
}

/**
 * 驱动起不来时**追加到报错里**的那一段（`AcpRuntimeAdapter` 的 `failureHint`）。
 *
 * 为什么值得多花一次进程探测：`claude-acp` 的失败终点是一句 "Internal error"，用户与元智能体
 * 都得从零开始摸环境。把这段拼上去，一次报错就把「认到了谁 / 传了什么 / 默认位置有没有」说清楚。
 */
export async function describeClaudeAcpFailure(options: DiagnoseOptions): Promise<string> {
  try {
    return describeDiagnosis(await diagnoseClaudeAcp(options));
  } catch (error) {
    return `运行时诊断本身失败了：${error instanceof Error ? error.message : String(error)}`;
  }
}

function statusMark(status: DiagnoseStatus): string {
  return status === "ok" ? "✓" : status === "skipped" ? "·" : "✗";
}

/** SDK 自己的可选平台包在不在（只用来解释现象，不影响判定）。 */
function sdkDefaultCandidates(roots: readonly string[], exists: (candidate: string) => boolean, list: (dir: string) => string[]): string[] {
  const found: string[] = [];
  for (const root of roots) {
    const scope = path.join(root, "node_modules", "@anthropic-ai");
    for (const name of list(scope)) {
      if (!name.startsWith("claude-agent-sdk")) continue;
      for (const candidate of [path.join(scope, name, "cli.js"), path.join(scope, name, "claude.exe"), path.join(scope, name, "claude")]) {
        if (exists(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

/**
 * 真跑一次 `--version`：8s 上限，把 stdout 首行 / 退出码 / stderr 末尾带回来。
 *
 * 起法跟着 `cliInvocation` 走（脚本入口用 node、垫片退化成 `cmd.exe /c`、原生 exe 直接 spawn）——
 * 和运行时真正启动它时一模一样，否则"诊断通过、实际起不来"就又回来了。
 */
export function probeVersion(invocation: CliInvocation, timeoutMs = 8000, nodeBinary: string = process.execPath): Promise<VersionProbe> {
  const entry = invocation.prefixArgs.length === 1 ? invocation.prefixArgs[0] : undefined;
  const plan = entry !== undefined && /\.[mc]?[jt]sx?$/i.test(entry)
    ? { command: nodeBinary, args: [entry] }
    : { command: invocation.command, args: [...invocation.prefixArgs] };
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: VersionProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(plan.command, [...plan.args, "--version"], { stdio: ["ignore", "pipe", "pipe"], ...platform.childSpawnOptions() });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出了 */ }
      finish({ ok: false, detail: `${timeoutMs}ms 内没有输出版本号（进程卡住）` });
    }, timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => finish({ ok: false, detail: `起不来：${error.message}` }));
    child.on("close", (code) => {
      const first = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (code === 0 && first) return finish({ ok: true, detail: first });
      const tail = stderr.trim().split(/\r?\n/).slice(-3).join(" / ");
      finish({ ok: false, detail: `退出码 ${code ?? "?"}${first ? `，输出：${first}` : ""}${tail ? `，stderr：${tail}` : ""}` });
    });
  });
}

/**
 * 「让元智能体去修」的会话提示词。
 *
 * 与接入契约（`contractActivationPrompt`）的分工：契约是"这个 CLI 的参数怎么拼"，平台自己学不会；
 * 这里是"这台机器上的 `claude` 在哪、怎么让它起得来"，是**环境**问题——同样写不进平台代码。
 * 两者都只让元智能体写**一个文件或改一处设置**，其余一律回报给人。
 */
export function runtimeRepairPrompt(request: { runtime: string; diagnosis: RuntimeDiagnosis; commandsFile: string; failure?: string }): string {
  // 两种交接口径：“会话起不来”（`failure` 缺省）与“接入本身失败”的验收动作不同：
  // 后者还要真的把驱动装上，否则改完设置依然停在未接入。
  const gate = request.failure
    ? [
      "3. **验收（硬门槛）**：改完你自己**再点一次接入**，并等到真的可用为止，而不是「看着对」：",
      "   `curl -s -X POST http://127.0.0.1:<平台端口>/api/runtime/" + request.runtime + "/install`",
      "   然后轮询 `curl -s http://127.0.0.1:<平台端口>/api/runtime/runtimes`，要求这一行的 `install` 消失在 `installing/failed` 之外、且 `healthy` 变成 `true`。只有这样才能回报完成。",
    ]
    : [
      "3. **验收（硬门槛）**：改完之后用平台自己的诊断接口确认，而不是「看着对」：",
      "   `curl -s http://127.0.0.1:<平台端口>/api/runtime/" + request.runtime + "/diagnose`",
      "   要求每一环都是 ✓（`sdkDefault` 那条允许 ✗，它只是解释现象）。然后新建一次会话真跑一轮，只有这样才能回报完成。",
    ];
  return [
    `平台上的运行时「${request.runtime}」建会话失败，诊断如下（平台刚现场跑出来的，可直接采信，但**要复核**）：`,
    "",
    "```",
    describeDiagnosis(request.diagnosis),
    "```",
    ...(request.failure
      ? ["", "平台自动安装驱动（「接入」）也失败了，错误原文：", "", "```", request.failure, "```"]
      : []),
    "",
    "## 你要做的",
    "",
    "1. 复核诊断里的每一条：路径是否真的存在、`claude --version` 手工再跑一次、垫片指向的 exe 是否可执行。不要跳过\"真的跑一次\"这一步。",
    "2. 修：**优先**把正确的可执行文件绝对路径写进 `" + request.commandsFile + "` 的 `claude` 键（形状 `{ \"claude\": \"<绝对路径>\" }`，文件不存在就建）。那是「设置 → 运行时」里那条路径的落点，改完下一次会话立刻生效，不需要重启平台。",
    "   - 如果 `claude` 根本没装：**不要**替用户装 Claude Code（体积与授权都不是你该替他决定的），停下来把「缺什么、装在哪、怎么装」报告给人。",
    "   - 如果 `claude` 在但起不来（依赖缺失、权限、架构不符）：也停下来报告，不要擅自下载几百 MB 的东西。",
    ...gate,
    "4. 回报：改了什么文件、改前改后的值、诊断接口返回的关键行、以及任何你**没能确认**的地方。没做到第 3 步就不许说修好了。",
    "",
    "## 边界",
    "",
    "- 只改 `" + request.commandsFile + "`（以及必要时向人报告）。不要改平台代码、不要改别的 Agent、不要动权限/密钥配置。",
    "- 不要为了让诊断变绿而伪造路径；找不到就说找不到。",
  ].join("\n");
}
