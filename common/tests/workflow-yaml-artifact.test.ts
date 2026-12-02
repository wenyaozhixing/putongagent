import { describe, expect, it } from "vitest";
import { isYamlArtifact, yamlProblem } from "../engine/workflow/yaml-artifact.js";

/**
 * 平台把「有非空白字节」当成「交出了结构化产出」，结果 8 份历史产物不是合法 YAML 却一路 PASS。
 * 这几个用例把「什么算平台能读回来」钉住：合法的不许被判死，写坏的必须报出行列。
 */
describe("yamlProblem", () => {
  it("合法 YAML 返回 undefined（别把好的判死）", () => {
    expect(yamlProblem("plan: 改 3 个文件\n")).toBeUndefined();
    expect(yamlProblem("steps:\n  - id: a\n    note: \"含: 冒号也行\"\n")).toBeUndefined();
    // 多行块文本里出现冒号、井号都是正常的，不该被当成写坏
    expect(yamlProblem("report: |\n  第一行\n  第二行: 含冒号也行\n")).toBeUndefined();
    expect(yamlProblem("")).toBeUndefined();
  });

  it("同名键写两遍：报行号（历史产物 244bb17d / 4a0deb76 就是这个）", () => {
    const problem = yamlProblem("a: 1\na: 2\n");
    expect(problem).toContain("第 2 行");
    expect(problem).toContain("Map keys must be unique");
  });

  it("值以反引号开头：报行号（历史产物 8f70e1ce 的 understand/plan 就是这个）", () => {
    const problem = yamlProblem("steps:\n  - `npm test` 先跑\n");
    expect(problem).toContain("第 2 行");
    expect(problem).toContain("reserved character");
  });

  it("紧凑嵌套（值里再写 key: value）：报行号（历史产物 e42b538a / 8f70e1ce implement 就是这个）", () => {
    const problem = yamlProblem("key: 说明: 细节\n");
    expect(problem).toContain("第 1 行");
    expect(problem).toContain("Nested mappings");
  });

  it("报错自带改法，模型看一眼就知道怎么修", () => {
    expect(yamlProblem("a: 1\na: 2\n")).toContain("要加引号");
  });
});

describe("isYamlArtifact", () => {
  it("只认 .yaml/.yml（大小写不敏感），别的产出不进这条规则", () => {
    expect(isYamlArtifact("plan.yaml")).toBe(true);
    expect(isYamlArtifact("REPORT.YML")).toBe(true);
    expect(isYamlArtifact("report.md")).toBe(false);
    expect(isYamlArtifact("change.json")).toBe(false);
  });
});
