import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildReviewPrompt, changedPaths, DEFAULT_REVIEWERS, maxDiffChars, panelReviewers, parseReviewVerdict, quorum, reviewerSpecs, runEvidence } from "../server/workflow/review.js";
import type { ReviewEnvironment } from "../server/workflow/review.js";
import type { ActionContext } from "../engine/workflow/index.js";

/** The smallest ActionContext `buildReviewPrompt` actually reads. */
function context(goal?: string): ActionContext {
  return {
    input: {},
    variables: goal ? { goal } : {},
    unit: { id: "review" },
    workflow: { name: "demo", units: [] },
  };
}

describe("multi-agent review panel config", () => {
  it("uses the default panel when the gate names none", () => {
    expect(reviewerSpecs(undefined)).toEqual(DEFAULT_REVIEWERS);
    expect(reviewerSpecs({ type: "review" })).toEqual(DEFAULT_REVIEWERS);
    expect(reviewerSpecs({ type: "review", reviewers: [] })).toEqual(DEFAULT_REVIEWERS);
  });

  it("accepts plain strings and {name, focus} objects", () => {
    expect(reviewerSpecs({ reviewers: ["看回归"] })).toEqual([{ name: "评审员1", focus: "看回归" }]);
    expect(reviewerSpecs({ reviewers: [{ name: "安全", focus: "看权限" }, {}] })).toEqual([
      { name: "安全", focus: "看权限" },
      { name: "评审员2", focus: "全面评审：正确性、回归、证据" },
    ]);
  });

  it("requires a strict majority unless a quorum is named", () => {
    expect(quorum(undefined, 3)).toBe(2);
    expect(quorum(undefined, 4)).toBe(3);
    expect(quorum({ min_approvals: 3 }, 3)).toBe(3);
    expect(quorum({ quorum: "2" }, 3)).toBe(2);
    // A quorum larger than the panel is clamped: requiring 5 of 3 would make PASS impossible.
    expect(quorum({ min_approvals: 5 }, 3)).toBe(3);
  });
});

describe("review verdict parsing", () => {
  it("reads a JSON verdict", () => {
    expect(parseReviewVerdict('{"verdict":"approve","reason":"看起来对"}')).toEqual({ verdict: "approve", reason: "看起来对" });
    expect(parseReviewVerdict('前言\n{"verdict":"reject","reason":"缺测试"}')).toEqual({ verdict: "reject", reason: "缺测试" });
  });

  it("treats a garbled or missing verdict as reject, never an accidental approve", () => {
    expect(parseReviewVerdict("我觉得可以").verdict).toBe("reject");
    expect(parseReviewVerdict("").verdict).toBe("reject");
    expect(parseReviewVerdict('{"verdict":"maybe"}').verdict).toBe("reject");
  });
});

describe("changedPaths", () => {
  it("reads modified, added, deleted and renamed entries from git status --porcelain -z", () => {
    // `-z` 记录以 NUL 分隔；renamed 的**原名**是紧随其后的一条独立记录，最终要提交的是新名。
    const status = [" M skills/a.md", "?? skills/new.md", "D  skills/gone.md", "R  skills/moved.md", "old/path.md", ""].join("\0");
    expect(changedPaths(status).sort()).toEqual(["skills/a.md", "skills/gone.md", "skills/moved.md", "skills/new.md"].sort());
  });

  it("keeps the change that follows a short rename source instead of swallowing it as the source", () => {
    // `-z` 里改名/复制的**来源**是一条裸路径（没有 "XY " 前缀），它不是空记录：短名来源（根级 `db`/`a`）
    // 一旦被当成空记录丢掉，后面那条真实改动就会顶上来源的位置、被 R/C 配对跳过 —— 写集少一条要提交的路径。
    // 记录顺序取自真实仓库：git mv db state.json 之后再改 c.ts 与 z.md。
    const status = [" M c.ts", "R  state.json", "db", " M z.md", ""].join("\0");
    expect(changedPaths(status).sort()).toEqual(["c.ts", "state.json", "z.md"]);
  });

  it("keeps a non-ASCII name byte-for-byte, because the approved paths get staged verbatim", () => {
    // `git status --short` 会把中文名转义成 `docs/\350\257\246…`——那不是磁盘上任何一个文件，提交必失败。
    const status = " M docs/详细设计/13-自进化机制设计.md\0?? 新 文件.md\0";
    expect(changedPaths(status)).toEqual(["docs/详细设计/13-自进化机制设计.md", "新 文件.md"]);
  });

  it("returns nothing for a clean tree", () => {
    expect(changedPaths("")).toEqual([]);
    expect(changedPaths("\0")).toEqual([]);
  });
});

describe("review prompt", () => {
  it("defaults to a limit that covers a real platform change, and lets the gate raise it", () => {
    expect(maxDiffChars(undefined)).toBe(120_000);
    expect(maxDiffChars({ type: "review" })).toBe(120_000);
    expect(maxDiffChars({ type: "review", max_diff_chars: 5_000 })).toBe(5_000);
    // Garbage in the gate must not silently shrink the reviewers' view to nothing.
    expect(maxDiffChars({ type: "review", max_diff_chars: 0 })).toBe(120_000);
    expect(maxDiffChars({ type: "review", max_diff_chars: "nope" })).toBe(120_000);
  });

  it("says so in the prompt when the diff was truncated, instead of hiding it", () => {
    const clipped = buildReviewPrompt(context("把平台改好"), { ok: true, output: "done" }, "x".repeat(50), true, 50);
    expect(clipped).toContain("被截断");
    const whole = buildReviewPrompt(context("把平台改好"), { ok: true, output: "done" }, "x".repeat(10), true, 50);
    expect(whole).not.toContain("被截断");
    // No changes at all is a different case: the reviewers judge the proposal itself.
    expect(buildReviewPrompt(context(), { ok: true, output: "plan" }, "", false, 50)).toContain("没有产生仓库改动");
  });
});

/** 只有 `panelReviewers` 真正读的字段；其余是 ReviewEnvironment 的形状要求。 */
function env(names: string[], self = "自开发agent"): ReviewEnvironment {
  return {
    agentRoot: "/tmp/self",
    agentName: self,
    agents: { list: async () => names.map((name) => ({ name, root: `/tmp/${name}`, revision: "rev" })) } as never,
    sessionId: "s",
    gitRoot: "/tmp/self",
    baseRevision: "rev",
    runtime: {} as never,
    connections: [],
  };
}

describe("跨 Agent 评审", () => {
  it("评审员可以指定由哪个 Agent 担任", () => {
    expect(reviewerSpecs({ reviewers: [{ name: "安全", focus: "看权限", agent: "对齐研究" }] })).toEqual([
      { name: "安全", focus: "看权限", agent: "对齐研究" },
    ]);
  });

  it("cross_agent 指定名字时，把那个 Agent 加进评审团", async () => {
    const reviewers = await panelReviewers({ type: "review", cross_agent: "对齐研究" }, env(["自开发agent", "对齐研究"]));
    expect(reviewers).toHaveLength(DEFAULT_REVIEWERS.length + 1);
    expect(reviewers.at(-1)?.agent).toBe("对齐研究");
  });

  it("cross_agent: true 时自己挑一个别的 Agent", async () => {
    const reviewers = await panelReviewers({ type: "review", cross_agent: true }, env(["自开发agent", "zeta", "alpha"]));
    expect(reviewers.at(-1)?.agent).toBe("alpha");
  });

  it("已经有人跨 Agent 了就不再重复添加", async () => {
    const reviewers = await panelReviewers(
      { type: "review", cross_agent: true, reviewers: [{ name: "外部", focus: "看范围", agent: "对齐研究" }] },
      env(["自开发agent", "对齐研究"]),
    );
    expect(reviewers).toHaveLength(1);
  });

  it("要求跨 Agent 却没有别的 Agent 时直接失败，不静默降级成自评", async () => {
    await expect(panelReviewers({ type: "review", cross_agent: true }, env(["自开发agent"]))).rejects.toThrow(/跨 Agent/);
  });
});

describe("评审员看得到方案", () => {
  it("把本步落盘的结构化产出放进评审 prompt（以前评审员只看到三句话）", () => {
    const prompt = buildReviewPrompt(context(), { ok: true, output: "方案已写" }, "", false, 50, {
      file: "/tmp/wf-propose.yaml",
      text: "改动：a.ts、b.ts；验证：npm test；回退：git_rollback",
    });
    expect(prompt).toContain("/tmp/wf-propose.yaml");
    expect(prompt).toContain("改动：a.ts、b.ts");
    expect(prompt).not.toContain("没有落盘结构化产出");
  });

  it("没有工件时明说证据不足，而不是让评审员凭空批准", () => {
    const prompt = buildReviewPrompt(context(), { ok: true, output: "做完了" }, "", false, 50);
    expect(prompt).toContain("没有落盘结构化产出");
  });

  // 判定节点（方案评审 / 改动评审）自己没有动作、没有产出。以前此时提示词直接说「没有产出，证据不足就 reject」，
  // 于是同一个流程有时 0/4 全否（看见了那句话），有时 3/4 通过（评审员自己去翻了盘）——过不过取决于它勤不勤奋。
  it("判定步骤没有自己的产出时，给出本轮产出清单并内联最近落盘的那份", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wf-evidence-"));
    const attachments = path.join(dir, "sessions", "attachments", "s");
    await mkdir(attachments, { recursive: true });
    await writeFile(path.join(attachments, "plan.yaml"), "改动：a.ts\n验证：npm test\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(path.join(attachments, "triage.yaml"), "两条 P0，范围最小\n", "utf8");

    // 当前节点自己的工件不存在，正是纯判定节点的真实处境。
    const own = { file: path.join(attachments, "dev-iteration-plan_review.yaml"), text: "" };
    const evidence = await runEvidence(own);

    expect(evidence).toContain(attachments);
    expect(evidence).toContain("plan.yaml");
    expect(evidence).toContain("triage.yaml");
    // 最近落盘的那份直接内联：不要求评审员必须先会翻盘才能评。
    expect(evidence).toContain("两条 P0，范围最小");

    const prompt = buildReviewPrompt(context(), { ok: true, output: "" }, "", false, 50, own, evidence);
    expect(prompt).toContain("本步是判定步骤");
    expect(prompt).toContain("两条 P0，范围最小");
    expect(prompt).not.toContain("证据不足就 reject");
  });

  it("本步自己的产出就是最新那份时，不重复内联一遍", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wf-evidence-own-"));
    const file = path.join(dir, "dev-iteration-fix.yaml");
    await writeFile(file, "改了两个文件\n", "utf8");

    const evidence = await runEvidence({ file, text: "改了两个文件" });

    expect(evidence).toContain("dev-iteration-fix.yaml");
    expect(evidence).not.toContain("最近落盘的产出正文");
  });

  it("目录不存在时不给空清单（宁可不写，也别让评审员以为看过了）", async () => {
    expect(await runEvidence({ file: path.join(tmpdir(), "nope", "x.yaml"), text: "" })).toBeUndefined();
  });
});
