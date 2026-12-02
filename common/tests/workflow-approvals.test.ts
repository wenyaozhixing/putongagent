import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { approvedPaths, latestHumanNote, platformRepoRun, writeApproval } from "../server/workflow/approvals.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function runDir(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "workflow-approval-test-"));
  roots.push(root);
  return root;
}

describe("approved paths", () => {
  it("counts a review panel's sign-off and a human's, but never an AI judge's", async () => {
    const dir = await runDir();
    // 2026-10-31 用户决定：工作流的目的是自动化，评审团通过后可以直接签写集。
    await writeApproval(dir, "review", { decision: "approve", at: "2026-01-01T00:00:00Z", by: "review-panel(3/3)", paths: ["skills/a.md", "skills/b.md"] });
    expect(await approvedPaths(dir, { writeset: "panel" })).toEqual(["skills/a.md", "skills/b.md"]);
    // AI 判定不是「几个独立评审员看过并投票」，仍然不产出写集。
    await writeApproval(dir, "judge", { decision: "approve", at: "2026-01-01T00:02:00Z", subject: "ai", paths: ["skills/c.md"] });
    expect(await approvedPaths(dir, { writeset: "panel" })).toEqual(["skills/a.md", "skills/b.md"]);
  });

  it("unions the human's paths with the panel's, deduplicated", async () => {
    const dir = await runDir();
    await writeApproval(dir, "review", { decision: "approve", at: "2026-01-01T00:00:00Z", subject: "panel", paths: ["skills/a.md", "skills/b.md"] });
    await writeApproval(dir, "approve", { decision: "approve", at: "2026-01-01T00:05:00Z", subject: "human", paths: ["skills/a.md"] });
    expect((await approvedPaths(dir, { writeset: "panel" })).sort()).toEqual(["skills/a.md", "skills/b.md"]);
  });

  it("does not count a panel's sign-off unless the workflow declares writeset: panel", async () => {
    const dir = await runDir();
    // 评审团三票可以全由同一个 Agent 的会话投出（那叫自评），所以「评审团通过」本身不构成独立同意。
    // 旧流程没写 writeset：提交范围仍然只有人能划——这是 0.1.107 及以前的行为。
    await writeApproval(dir, "review", { decision: "approve", at: "2026-01-01T00:00:00Z", subject: "panel", paths: ["skills/a.md"] });
    expect(await approvedPaths(dir)).toEqual([]);
    expect(await approvedPaths(dir, { writeset: "human" })).toEqual([]);
    expect(await approvedPaths(dir, { writeset: "panel" })).toEqual(["skills/a.md"]);
  });

  it("treats a record with no signature as the human's, and an unreadable one as nobody's", async () => {
    const dir = await runDir();
    await writeApproval(dir, "legacy", { decision: "approve", at: "2026-01-01T00:00:00Z", paths: ["skills/c.md"] });
    await writeApproval(dir, "other", { decision: "approve", at: "2026-01-01T00:01:00Z", by: "some-agent", paths: ["skills/d.md"] });
    // 没署名的旧记录是人批的；认不出来的署名一律不算人。
    expect(await approvedPaths(dir)).toEqual(["skills/c.md"]);
  });

  it("ignores rejected decisions and unreadable files", async () => {
    const dir = await runDir();
    await writeApproval(dir, "review", { decision: "reject", at: "2026-01-01T00:00:00Z", paths: ["skills/a.md"] });
    await writeApproval(dir, "approve", { decision: "approve", at: "2026-01-01T00:05:00Z", paths: ["skills/b.md"] });
    expect(await approvedPaths(dir)).toEqual(["skills/b.md"]);
  });

  it("returns the human's latest note for the step that resumes after the gate", async () => {
    const dir = await runDir();
    await writeApproval(dir, "ask_human", { decision: "approve", at: "2026-01-01T00:00:00Z", reason: "先按 A 方案做" });
    await writeApproval(dir, "review", { decision: "approve", at: "2026-01-01T01:00:00Z", by: "review-panel(2/3)", reason: "2/3 评审通过" });
    await writeApproval(dir, "ask_human", { decision: "approve", at: "2026-01-01T02:00:00Z", reason: "改成 B 方案" });
    // 评审团的理由是平台自己写的，不是人说的话，不能冒充人的补充。
    expect(await latestHumanNote(dir)).toBe("改成 B 方案");
  });

  it("has no note when the human only said 批准", async () => {
    const dir = await runDir();
    await writeApproval(dir, "approve", { decision: "approve", at: "2026-01-01T00:00:00Z", paths: ["skills/a.md"] });
    expect(await latestHumanNote(dir)).toBeUndefined();
  });
});

describe("platform repo runs", () => {
  // 批准范围的白名单只对「Agent 资产」成立。平台自开发 run 提交的是 `common/**` 这类源码，
  // 套资产白名单会让人的批准直接被 400 掉，run 永远过不去那道门。
  it("recognizes a run whose repo is not the agent workspace", () => {
    expect(platformRepoRun({ repoRoot: "/repo/platform" }, "/agents/demo")).toBe(true);
    expect(platformRepoRun({ repoRoot: "/agents/demo" }, "/agents/demo")).toBe(false);
    expect(platformRepoRun({}, "/agents/demo")).toBe(false);
  });
});
