import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createToolReadPatternExtension,
  findPatternSpans,
  formatPatternResult,
  READ_PATTERN_MAX_MATCHES,
  resolveReadPatternEnabled,
  stripReadNotices,
} from "../engine/runtime/tool-read-pattern.js";

const fileWith = (lines: number, hitLines: number[], name = "a.ts"): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "read-pattern-"));
  const body = Array.from({ length: lines }, (_, index) => (hitLines.includes(index + 1) ? `const seller_id = ${index + 1};` : `const filler${index + 1} = 0;`)).join("\n");
  const file = path.join(dir, name);
  writeFileSync(file, `${body}\n`, "utf8");
  return file;
};

describe("findPatternSpans · 命中折成行段", () => {
  it("single hit gets context on both sides", () => {
    const lines = Array.from({ length: 100 }, (_, i) => (i === 49 ? "seller_id = 1" : "x"));
    const { spans, matches } = findPatternSpans(lines, /seller_id/, 5);
    expect(matches).toBe(1);
    expect(spans).toEqual([{ start: 45, end: 55, firstHit: 50 }]);
  });

  it("clamps at file edges", () => {
    const lines = ["seller_id = 1", ...Array.from({ length: 9 }, () => "x")];
    expect(findPatternSpans(lines, /seller_id/, 5).spans).toEqual([{ start: 1, end: 6, firstHit: 1 }]);
    const tail = [...Array.from({ length: 9 }, () => "x"), "seller_id"];
    expect(findPatternSpans(tail, /seller_id/, 5).spans).toEqual([{ start: 5, end: 10, firstHit: 10 }]);
  });

  it("merges spans whose context overlaps", () => {
    // 10 行内两处命中，上下文 5 → 两段本就相接，应合成一段
    const lines = Array.from({ length: 40 }, (_, i) => ([9, 14].includes(i) ? "seller_id" : "x"));
    const { spans } = findPatternSpans(lines, /seller_id/, 5);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toEqual({ start: 5, end: 20, firstHit: 10 });
  });

  it("caps the number of spans and reports truncation", () => {
    const lines = Array.from({ length: 400 }, (_, i) => (i % 40 === 0 ? "seller_id" : "x"));
    const { spans, matches, truncated } = findPatternSpans(lines, /seller_id/, 2);
    expect(spans.length).toBeLessThanOrEqual(READ_PATTERN_MAX_MATCHES);
    expect(matches).toBe(10);
    expect(truncated).toBe(true);
  });

  it("dense hits drop context instead of merging back into the whole file", () => {
    // 实测 bbb167af：64 行文件里 57 处命中，上下文全被合并成两段 → 等于整篇读了 15.4KB。
    const lines = Array.from({ length: 64 }, (_, i) => (i < 57 ? "const seller_id = 1" : "const filler = 0"));
    const { spans, matches, dense, context } = findPatternSpans(lines, /seller_id/, 15);
    expect(matches).toBe(57);
    expect(dense).toBe(true);
    expect(context).toBe(0);
    // 不验证「每段只有 1 行」：连续命中的行合成一段是对的，关键是段里没混进任何非命中行
    expect(spans.every((span) => lines.slice(span.start - 1, span.end).every((line) => /seller_id/.test(line)))).toBe(true);
    expect(spans.length).toBeLessThanOrEqual(READ_PATTERN_MAX_MATCHES);
  });


  it("dense mode still lists every hit instead of clipping to 8", () => {
    // 实测 api_order.py：27 处命中，若沿用 maxMatches=8 就只剩 8 行清单，漏掉大部分命中。
    const lines = Array.from({ length: 200 }, (_, i) => (i % 4 === 0 ? "seller_id" : "x"));
    const { spans, matches, truncated } = findPatternSpans(lines, /seller_id/, 15);
    expect(matches).toBe(50);
    // 每 4 行一处、密集模式下不给上下文 → 50 处各自成段，不被 maxMatches=8 截掉
    expect(spans.length).toBe(50);
    expect(truncated).toBe(false);
  });

  it("a merged span never grows past the line cap", () => {
    // 20 处命中（刚好不算密集）、间隔 10 行、上下文 15 → 不设上限就会一路合并成 200+ 行。
    const lines = Array.from({ length: 300 }, (_, i) => (i % 10 === 0 && i < 200 ? "seller_id" : "x"));
    const { spans } = findPatternSpans(lines, /seller_id/, 15);
    expect(spans.length).toBeGreaterThan(1);
    expect(spans.every((span) => span.end - span.start + 1 <= 200)).toBe(true);
  });

  it("a global-flag pattern does not leak state between lines", () => {
    const lines = ["seller_id", "seller_id", "seller_id"];
    expect(findPatternSpans(lines, /seller_id/g, 0).matches).toBe(3);
  });

  it("zero context returns only the hit line", () => {
    const lines = ["a", "seller_id", "c"];
    expect(findPatternSpans(lines, /seller_id/, 0).spans).toEqual([{ start: 2, end: 2, firstHit: 2 }]);
  });
});

describe("formatPatternResult · 模型看到的那段正文", () => {
  it("says how many hits and which line ranges", () => {
    const text = formatPatternResult("a.ts", "seller_id", [{ text: "seller_id = 1", span: { start: 45, end: 55, firstHit: 50 } }], 1, false);
    expect(text).toContain("命中 1 处");
    expect(text).toContain("45-55 行");
    expect(text).toContain("首处命中 50");
    expect(text).toContain("seller_id = 1");
  });

  it("clips oversized results with an actionable hint", () => {
    const parts = Array.from({ length: 40 }, (_, i) => ({ text: "x".repeat(2000), span: { start: i + 1, end: i + 1, firstHit: i + 1 } }));
    const text = formatPatternResult("a.ts", "x", parts, 40, true);
    // 与 bash 同口径 8KB：+ 截断提示自身的余量
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(9 * 1024);
    expect(text).toContain("已按 8KB 截断");
  });

  it("says it dropped context when hits are dense", () => {
    const text = formatPatternResult("a.ts", "x", [{ text: "x = 1", span: { start: 3, end: 3, firstHit: 3 } }], 57, true, true);
    expect(text).toContain("命中密集");
    expect(text).toContain("只回命中行");
  });
});

describe("createToolReadPatternExtension · 接在 pi 上的行为", () => {
  const register = (options: { cwd: string; enabled?: boolean }): { def: any } => {
    let def: any;
    const pi = { registerTool: (tool: unknown) => { def = tool; } } as unknown as ExtensionAPI;
    createToolReadPatternExtension(options)(pi);
    return { def };
  };

  it("registers a tool named read with the extra pattern parameter", () => {
    const { def } = register({ cwd: tmpdir() });
    expect(def.name).toBe("read");
    expect(Object.keys(def.parameters.properties)).toEqual(["path", "offset", "limit", "pattern", "context"]);
  });

  it("pattern returns the hit with context, and no offset/limit is needed", async () => {
    const file = fileWith(200, [120]);
    const { def } = register({ cwd: path.dirname(file) });
    const result = await def.execute("call-1", { path: file, pattern: "seller_id", context: 3 }, undefined, undefined, undefined);
    const text = result.content[0].text as string;
    expect(text).toContain("命中 1 处");
    expect(text).toContain("const seller_id = 120;");
    expect(text).not.toContain("const filler1 = 0;");
    expect(text).toContain(`117-123 行`);
  });

  it("a pattern with no hits says so instead of returning junk", async () => {
    const file = fileWith(20, []);
    const { def } = register({ cwd: path.dirname(file) });
    const text = (await def.execute("c", { path: file, pattern: "nope_not_here" }, undefined, undefined, undefined)).content[0].text as string;
    expect(text).toContain("0 处命中");
  });

  it("an invalid regex reports the error instead of silently returning nothing", async () => {
    const file = fileWith(5, []);
    const { def } = register({ cwd: path.dirname(file) });
    const text = (await def.execute("c", { path: file, pattern: "([" }, undefined, undefined, undefined)).content[0].text as string;
    expect(text).toContain("无效的正则");
  });

  it("without pattern it behaves exactly like the built-in read (line range)", async () => {
    const file = fileWith(50, []);
    const { def } = register({ cwd: path.dirname(file) });
    const text = (await def.execute("c", { path: file, offset: 3, limit: 2 }, undefined, undefined, undefined)).content[0].text as string;
    expect(text).toContain("const filler3 = 0;");
    expect(text).toContain("const filler4 = 0;");
    expect(text).not.toContain("const filler5 = 0;");
  });

  it("a dense multi-branch pattern stays small instead of returning the file", async () => {
    // 复现 bbb167af 的读法：`def |seller_id|app_id|verify|charset|gbk|total_amount` 在 64 行里命中 57 处
    const dir = mkdtempSync(path.join(tmpdir(), "read-pattern-dense-"));
    const file = path.join(dir, "api_order.py");
    const body = Array.from({ length: 64 }, (_, index) =>
      index % 2 === 0 ? `    def handler_${index}(self, seller_id=None, app_id=None):` : `        charset = "gbk"; total_amount = verify(1)`, // 每行都命中
    ).join("\n");
    writeFileSync(file, `${body}\n`, "utf8");
    const { def } = register({ cwd: dir });
    const text = (await def.execute("c", { path: file, pattern: "def|seller_id|app_id|verify|charset|gbk|total_amount" }, undefined, undefined, undefined)).content[0].text as string;
    expect(text).toContain("命中密集");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(9 * 1024);
  });

  it("a missing file reports an error rather than throwing", async () => {
    const { def } = register({ cwd: tmpdir() });
    const result = await def.execute("c", { path: "/nope/nope.ts", pattern: "x" }, undefined, undefined, undefined);
    expect(result.details.isError).toBe(true);
  });

  it("is on by default, and off only when the env knob says so", () => {
    expect(resolveReadPatternEnabled({})).toBe(true);
    expect(resolveReadPatternEnabled({ PROTO_AGENT_READ_PATTERN: "0" })).toBe(false);
  });
});

describe("stripReadNotices · 不让内层 read 的续读提示把模型再拉回去", () => {
  it("drops 'more lines' and 'Showing lines' notices, keeps the code", () => {
    const text = "export function planReadExpansion(options: {\n\n[536 more lines in file. Use offset=24 to continue.]";
    expect(stripReadNotices(text)).toBe("export function planReadExpansion(options: {");
    const truncated = "const a = 1;\n\n[Showing lines 1-2000 of 2600. Use offset=2001 to continue.]";
    expect(stripReadNotices(truncated)).toBe("const a = 1;");
  });

  it("leaves ordinary code untouched", () => {
    expect(stripReadNotices("const x = 1;\n// 还有 3 行这种说法在代码里\nconst y = 2;")).toBe("const x = 1;\n// 还有 3 行这种说法在代码里\nconst y = 2;");
  });
});
