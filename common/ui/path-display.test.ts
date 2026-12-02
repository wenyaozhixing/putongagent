import { describe, expect, it } from "vitest";
import { prettyPath, prettyText, relPath } from "./src/path-display.js";

/**
 * 界面上显示路径的规则（P0：界面不露本机绝对路径）。
 *
 * 这些用例就是改单的验收口径：主目录写成 `~`、工作区里的文件写成相对路径、**真实路径一个字不改**。
 */

describe("prettyPath", () => {
  it("主目录写成 ~，剩下的部分保留", () => {
    expect(prettyPath("/home/ylb/.local/share/proto-agent", "/home/ylb")).toBe("~/.local/share/proto-agent");
    expect(prettyPath("/home/ylb", "/home/ylb")).toBe("~");
  });

  it("Windows 上写成 %USERPROFILE%（桌面版的数据目录在这里）", () => {
    expect(prettyPath("C:\\Users\\ylb\\AppData\\Local\\proto-agent", "C:\\Users\\ylb")).toBe("%USERPROFILE%\\AppData\\Local\\proto-agent");
  });

  it("不在主目录下的原样返回：宁可显示真路径，也不要造一个假的", () => {
    expect(prettyPath("/opt/proto-agent", "/home/ylb")).toBe("/opt/proto-agent");
    // 只是前缀相同的另一个目录，不能当成主目录截掉。
    expect(prettyPath("/home/ylb2/x", "/home/ylb")).toBe("/home/ylb2/x");
  });

  it("空值不炸，返回空串（界面自己显示 —）", () => {
    expect(prettyPath(null, "/home/ylb")).toBe("");
    expect(prettyPath("/home/ylb/x", null)).toBe("/home/ylb/x");
  });
});

describe("relPath", () => {
  it("工作区里的路径写成相对路径", () => {
    expect(relPath("/data/agents/demo/artifacts/a.md", "/data/agents/demo")).toBe("artifacts/a.md");
    expect(relPath("/data/agents/demo", "/data/agents/demo")).toBe(".");
  });

  it("工作区外的路径与方法别名原样返回", () => {
    expect(relPath("/etc/hosts", "/data/agents/demo")).toBe("/etc/hosts");
    expect(relPath("/data/agents/demo2/x", "/data/agents/demo")).toBe("/data/agents/demo2/x");
    expect(relPath("artifacts/a.md", "/data/agents/demo")).toBe("artifacts/a.md");
  });
});

describe("prettyText", () => {
  const root = "/data/agents/demo";
  const home = "/home/ylb";

  it("命令里的工作区路径改成相对路径（这条命令仍可直接执行的前提变了，所以只在显示层做）", () => {
    expect(prettyText("cat /data/agents/demo/artifacts/a.md", root, home)).toBe("cat artifacts/a.md");
  });

  it("工作区外的绝对路径退回主目录缩写", () => {
    expect(prettyText("ls /home/ylb/knowledge", root, home)).toBe("ls ~/knowledge");
  });

  it("只替换整段路径的前缀，别处的同名字符串不动", () => {
    expect(prettyText("echo /data/agents/demolition", root, home)).toBe("echo /data/agents/demolition");
    expect(prettyText("grep -r foo ./artifacts", root, home)).toBe("grep -r foo ./artifacts");
  });

  it("出现多次也全部替换（一条命令里两个文件）", () => {
    expect(prettyText("cp /data/agents/demo/a /data/agents/demo/b", root, home)).toBe("cp a b");
  });
});
