import { describe, expect, it } from "vitest";
import { splitMarkdownBlocks } from "./src/markdown-blocks";

const join = (text: string): string => splitMarkdownBlocks(text).join("");

describe("splitMarkdownBlocks", () => {
  it("按空白行切段落，且切分不增删字符", () => {
    const text = "第一段\n\n第二段\n\n- 甲\n- 乙\n";
    // 列表紧跟段落时并进同一块（Markdown 里本来就是一个段落 + 一个列表，切开只是多一次解析）。
    expect(splitMarkdownBlocks(text)).toEqual(["第一段\n\n", "第二段\n\n- 甲\n- 乙\n"]);
    expect(join(text)).toBe(text);
  });

  it("松散列表不被切成两张（列表项开头并回上一块）", () => {
    const text = "- 甲\n\n- 乙\n\n- 丙\n";
    // 切开会重新编号 / 重新起列表，所以整段必须是一块。
    expect(splitMarkdownBlocks(text)).toEqual([text]);
  });

  it("表格中间的空白行不把表断成两张", () => {
    const text = "| a | b |\n| - | - |\n\n| 1 | 2 |\n";
    expect(splitMarkdownBlocks(text)).toEqual([text]);
  });

  it("围栏代码块里的空白行不切", () => {
    const text = "说明\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n结尾\n";
    expect(splitMarkdownBlocks(text)).toEqual(["说明\n\n", "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n", "结尾\n"]);
    expect(join(text)).toBe(text);
  });

  it("波浪线围栏同样按围栏处理", () => {
    const text = "~~~\na\n\nb\n~~~\n\n尾\n";
    expect(splitMarkdownBlocks(text)).toEqual(["~~~\na\n\nb\n~~~\n\n", "尾\n"]);
  });

  it("引用式链接定义存在时整篇不切", () => {
    const text = "见 [文档][doc]。\n\n另一段。\n\n[doc]: https://example.com\n";
    expect(splitMarkdownBlocks(text)).toEqual([text]);
  });

  it("脚注定义存在时整篇不切", () => {
    const text = "正文[^1]\n\n另一段\n\n[^1]: 注释\n";
    expect(splitMarkdownBlocks(text)).toEqual([text]);
  });

  it("缩进续行并回上一块", () => {
    const text = "1. 第一步\n\n   继续说明\n\n2. 第二步\n";
    expect(splitMarkdownBlocks(text)).toEqual([text]);
  });

  it("空文本返回空数组", () => {
    expect(splitMarkdownBlocks("")).toEqual([]);
  });
});
