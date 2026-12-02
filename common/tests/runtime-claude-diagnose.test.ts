import { describe, expect, it } from "vitest";
import path from "node:path";
import type { CliInvocation } from "../../platforms/index.js";
import { diagnoseClaudeAcp, describeDiagnosis, runtimeRepairPrompt, type DiagnoseOptions } from "../engine/runtime/claude-diagnose.js";

/**
 * `claude-acp` 为什么起不来（真实故障：一句 "Internal error" 背后有六个位置）。
 *
 * 现场（win11）：驱动装好了、`claude` 也在 PATH 上（npm 垫片 → `bin\claude.exe`），但平台没把那个 exe
 * 翻译成 `CLAUDE_CODE_EXECUTABLE`，SDK 就去自己的默认位置找（`--omit=optional` 没装）→ 找不到。
 * 用户从界面上分不清是登录、网络、没装还是缺文件。这些用例钉住"诊断要说得出是哪一环"。
 */
const ROOT = "/data/runtime";
// 用 POSIX 绝对路径：`describeShape` 与 `resolveSdkExecutable` 都按宿主平台的 `path` 判绝对路径，
// Windows 的垫片形态靠 `invocation` 注入来测（与 runtime-sdk-executable.test.ts 同法）。
const WINDIR = "/data/Programs/ProtoAgent";

function options(overrides: Partial<DiagnoseOptions> = {}): DiagnoseOptions {
  return {
    runtimeRoot: ROOT,
    // 「设置 → 运行时」填的两条绝对路径 = 最可控的来源（不碰真实 PATH 与磁盘）。
    commands: {
      "claude-acp": path.join(ROOT, "deps", "claude-agent-acp", "node_modules", ".bin", "claude-agent-acp"),
      claude: path.join(WINDIR, "claude.exe"),
    },
    exists: () => true,
    list: () => [],
    probe: async () => ({ ok: true, detail: "2.1.304 (Claude Code)" }),
    invocation: (command) => ({ command, prefixArgs: [] }),
    ...overrides,
  };
}

const step = (diagnosis: Awaited<ReturnType<typeof diagnoseClaudeAcp>>, id: string) => diagnosis.steps.find((entry) => entry.id === id)!;

describe("diagnoseClaudeAcp", () => {
  it("全通：驱动、claude、启动形态、实跑、CLAUDE_CODE_EXECUTABLE 都 ✓", async () => {
    const diagnosis = await diagnoseClaudeAcp(options());
    expect(diagnosis.ok).toBe(true);
    for (const id of ["driver", "claude", "shim", "version", "env"]) expect(step(diagnosis, id).status).toBe("ok");
    expect(step(diagnosis, "env").detail).toContain("claude.exe");
  });

  it("垫片解不开就是解不开：`CLAUDE_CODE_EXECUTABLE` 什么都没传，结论指向这一环", async () => {
    // 平台层只能退回 `cmd.exe /c claude.cmd`：SDK 把 `.cmd` 当原生二进制 spawn，所以宁可不传。
    const shim = path.join(WINDIR, "claude.cmd");
    const diagnosis = await diagnoseClaudeAcp(options({
      commands: { "claude-acp": path.join(ROOT, "deps", "claude-agent-acp", "node_modules", ".bin", "claude-agent-acp"), claude: shim },
      invocation: () => ({ command: "cmd.exe", prefixArgs: ["/c", shim] }),
    }));
    expect(diagnosis.ok).toBe(false);
    expect(step(diagnosis, "shim").status).toBe("broken");
    expect(step(diagnosis, "env").status).toBe("broken");
    expect(step(diagnosis, "env").detail).toContain("什么都没传");
    expect(diagnosis.summary).toContain("可启动形态");
  });

  it("脚本入口走 node（npm 垫片的常规形态）也算通", async () => {
    const entry = path.join(WINDIR, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    const diagnosis = await diagnoseClaudeAcp(options({ invocation: () => ({ command: "/usr/bin/node", prefixArgs: [entry] }) }));
    expect(step(diagnosis, "shim").status).toBe("ok");
    expect(step(diagnosis, "shim").detail).toContain("cli.js");
    expect(diagnosis.ok).toBe(true);
  });

  it("驱动不在：说清缺哪个包、装到哪、下一步怎么装", async () => {
    const diagnosis = await diagnoseClaudeAcp(options({ commands: { claude: path.join(WINDIR, "claude.exe") }, exists: () => false }));
    expect(step(diagnosis, "driver").status).toBe("missing");
    expect(step(diagnosis, "driver").hint).toContain("接入");
    expect(diagnosis.ok).toBe(false);
  });

  it("`claude` 没装：不编路径，直接说「没找到」并指出设置项", async () => {
    // `exists: () => false` = 设置里的路径不存在、PATH 上也查不到（`locateRuntimeCommand` 直接回 undefined）。
    const diagnosis = await diagnoseClaudeAcp(options({ commands: { claude: "/nope/claude" }, exists: () => false }));
    expect(step(diagnosis, "claude").status).toBe("missing");
    expect(step(diagnosis, "claude").hint).toContain("Claude Code");
    // 后面几步不该假装有结论：要么跳过，要么明确指回上一步。
    expect(["skipped", "missing"]).toContain(step(diagnosis, "shim").status);
    expect(step(diagnosis, "env").hint).toContain("`claude` 本体");
  });

  it("文件在但起不来：`--version` 实跑失败就判 broken（0.1.46 之前只看文件在不在的教训）", async () => {
    const diagnosis = await diagnoseClaudeAcp(options({ probe: async () => ({ ok: false, detail: "退出码 1，stderr：EACCES" }) }));
    expect(step(diagnosis, "version").status).toBe("broken");
    expect(step(diagnosis, "version").detail).toContain("EACCES");
    expect(diagnosis.ok).toBe(false);
  });

  it("SDK 自己的平台包缺失只解释现象，不让整条诊断变红", async () => {
    const diagnosis = await diagnoseClaudeAcp(options({ list: () => ["claude-agent-sdk", "sdk"], exists: (candidate) => !candidate.includes("@anthropic-ai") }));
    expect(step(diagnosis, "sdkDefault").status).toBe("missing");
    expect(step(diagnosis, "sdkDefault").hint).toContain("不是必须");
    expect(diagnosis.ok).toBe(true);
  });

  it("describeDiagnosis 把每一环排成带标记的行（报错里直接可读）", async () => {
    const text = describeDiagnosis(await diagnoseClaudeAcp(options({ probe: async () => ({ ok: false, detail: "退出码 1" }) })));
    expect(text).toContain("✓ ACP 驱动");
    expect(text).toContain("✗ `claude --version` 实跑");
    expect(text.split("\n").length).toBeGreaterThan(5);
  });
});

describe("runtimeRepairPrompt", () => {
  const diagnosis = {
    runtime: "claude-acp",
    ok: false,
    summary: "卡在「交给驱动的 CLAUDE_CODE_EXECUTABLE」",
    steps: [{ id: "env", label: "交给驱动的 CLAUDE_CODE_EXECUTABLE", status: "broken" as const, detail: "什么都没传" }],
  };

  it("给出落点文件、硬门槛与边界（不许替用户装 CLI、不许改平台代码）", () => {
    const prompt = runtimeRepairPrompt({ runtime: "claude-acp", diagnosis, commandsFile: "/data/runtime/runtime-commands.json" });
    expect(prompt).toContain("/data/runtime/runtime-commands.json");
    expect(prompt).toContain("硬门槛");
    expect(prompt).toContain("/api/runtime/claude-acp/diagnose");
    expect(prompt).toContain("不要改平台代码");
    expect(prompt).toContain("什么都没传");
  });
});
