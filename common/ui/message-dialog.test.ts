import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MessageDialog } from "./src/components/shared";

/**
 * 锁住两件事，都是「用户截图报丑」那次留下的：
 *
 * 1. 结果告知必须是**壳内弹窗**，不是原生 `window.alert`。原生框的标题栏写着 `127.0.0.1:8699 显示`，
 *    字体/圆角/按钮都由浏览器定，还叠在导入弹窗上面——像两套程序拼在一起。
 * 2. 警告要**逐条列出来**，不能和标题揉成一段（导入时那句「本机没有这个模型」就是用户下一步要办的事）。
 *
 * 第 2 条能 SSR 断言；第 1 条只能扫源码，因为「没调用 alert」是个否定事实。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("结果告知弹窗（MessageDialog）", () => {
  it("是一个模态对话框，标题与警告分层，警告逐条成项", () => {
    const html = renderToStaticMarkup(createElement(MessageDialog, {
      title: "已导入「产品发布和运营」",
      warnings: ["该智能体原来的模型在本机不存在，已回退为默认；请在「Agent 设置」里重选一次。", "第二条警告"],
      onClose: () => undefined,
    }));
    expect(html).toContain('role="dialog"');
    expect(html).toContain("aria-modal");
    expect(html).toContain("已导入「产品发布和运营」");
    // 每条警告各占一个 <li>：揉成一段时用户扫不出来，也就不会去处理。
    expect(html.match(/<li>/g)?.length).toBe(2);
    expect(html).toContain("已回退为默认");
    // 确认按钮在弹窗里，不需要用户去关浏览器框。
    expect(html).toContain("确定");
  });

  it("没有警告时不留一个空的列表壳", () => {
    const html = renderToStaticMarkup(createElement(MessageDialog, { title: "已导入「X」", onClose: () => undefined }));
    expect(html).not.toContain("<li>");
    expect(html).not.toContain("message-warnings");
  });
});

describe("界面里不再有原生 alert / confirm / prompt", () => {
  /** 注释里提到它们是允许的（那是在解释为什么不用），所以先去掉注释再扫。 */
  const stripComments = (source: string) => source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("app.tsx（导入 / 覆盖确认 / 解锁这些流程都在这里）", () => {
    const source = stripComments(readFileSync(path.join(HERE, "src/app.tsx"), "utf8"));
    for (const call of ["window.alert(", "window.confirm(", "window.prompt("]) {
      expect(source).not.toContain(call);
    }
  });
});
