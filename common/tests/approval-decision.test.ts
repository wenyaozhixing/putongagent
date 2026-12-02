import { describe, expect, it } from "vitest";
import { parseApprovalDecision } from "../server/routes/sessions.js";
import { nonAssetPaths } from "../server/workflow/approvals.js";

/**
 * A chat reply decides a `type: human` gate, so the words a human types to say NO must never read
 * as a yes. 「不批准」 contains 「批准」, so a plain substring match approved the very thing the human
 * was refusing — the run committed changes that were meant to be blocked.
 */
describe("chat gate decision", () => {
  it("reads a plain approval", () => {
    for (const text of ["批准", "同意", "确认", "通过", "可以", "继续", "执行", "approve", "ok", "yes"]) {
      expect(parseApprovalDecision(text), text).toBe("approve");
    }
  });

  it("reads a plain rejection", () => {
    for (const text of ["拒绝", "驳回", "取消", "不要", "停止", "终止", "reject", "cancel", "no", "stop"]) {
      expect(parseApprovalDecision(text), text).toBe("reject");
    }
  });

  it("reads a negated approval as a rejection, never as an approval", () => {
    for (const text of ["不批准", "我不同意", "先不批准", "不同意", "不可以", "暂不确认", "别执行", "未批准", "不能同意"]) {
      expect(parseApprovalDecision(text), text).toBe("reject");
    }
  });

  it("does not let a negation far from the approving word flip a real approval", () => {
    expect(parseApprovalDecision("没问题，批准")).toBe("approve");
    expect(parseApprovalDecision("不管怎样，同意")).toBe("approve");
  });

  it("leaves a longer message alone — it is an instruction, not a decision", () => {
    expect(parseApprovalDecision("再帮我看看这个计划有没有风险")).toBeNull();
    expect(parseApprovalDecision("先看看这个计划还有没有风险，我们再讨论下一步怎么做")).toBeNull();
  });
});

/**
 * 批准范围是「这次提交能写什么」的唯一来源，`git_commit` 遇到一个非资产就把整单拒收。所以判定必须
 * 在人按下批准的那一刻给出，而不是让人等下一步的失败（那次失败只写进运行记录，界面上什么都看不到）。
 */
describe("批准范围的资产校验", () => {
  it("只挑出非资产，白名单内的路径原样保留", () => {
    expect(nonAssetPaths(["agent.md", "skills/a/", "workflows/x/workflow.yaml", "tmp/", "gene.local.md"])).toEqual(["tmp/"]);
  });

  it("确定性工程目录不算资产——它必须留在 .gitignore 里", () => {
    expect(nonAssetPaths(["tmp/nr-smoke", "artifacts/out.png", "sessions/s1.json", "node_modules/x"])).toEqual([
      "tmp/nr-smoke",
      "artifacts/out.png",
      "sessions/s1.json",
      "node_modules/x",
    ]);
  });

  it("没有路径就没有意见（未给范围的批准不该被这条路拦下）", () => {
    expect(nonAssetPaths([])).toEqual([]);
  });
});
