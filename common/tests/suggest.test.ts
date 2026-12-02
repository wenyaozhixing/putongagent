import { describe, expect, it } from "vitest";
import { isWorkspacePath } from "../server/workflow/suggest.js";

describe("isWorkspacePath", () => {
  it("accepts a concrete asset path and rejects a path-like phrase", () => {
    expect(isWorkspacePath("skills/self-test/SKILL.md")).toBe(true);
    expect(isWorkspacePath("agent.md")).toBe(true);
    expect(isWorkspacePath("knowledge/wiki/platform/product-positioning.md")).toBe(true);
    // A Plan sometimes writes a path-like PHRASE into a list field; a human editing the approve
    // dialog used to catch it, so auto-filled chat approval must drop it before `git add`.
    expect(isWorkspacePath("skills/（新增测试用 Skill 目录与 SKILL.md）")).toBe(false);
    expect(isWorkspacePath("skills/a b")).toBe(false);
    expect(isWorkspacePath("/etc/passwd")).toBe(false);
    expect(isWorkspacePath("skills/../secret")).toBe(false);
    expect(isWorkspacePath("README.md")).toBe(false);
  });
});
