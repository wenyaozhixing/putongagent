import { describe, expect, it } from "vitest";
import { isPreviewable, locksScripts, PREVIEW_TEXT_LIMIT, previewKind, readableSize } from "./src/preview";

/**
 * 「哪种文件能在抽屉里看」的判定矩阵。
 *
 * 这张表是**一处判定、两处信任**：抽屉按它选节点，路由按同一个 MIME 选 CSP。判定一旦把
 * `text/html` 认错，等于上传来的文件在预览里跑脚本；把 SVG 认成 `html` 也是一样——所以 SVG 必须
 * 落到 `image`（走 `<img>`，脚本不执行）。
 */
describe("previewKind", () => {
  it("HTML 只有两种写法算 HTML（xhtml 也要算，它是浏览器真会渲染的那个文档类型）", () => {
    expect(previewKind("text/html")).toBe("html");
    expect(previewKind("application/xhtml+xml")).toBe("html");
    expect(previewKind("text/html; charset=utf-8")).toBe("html");
    expect(previewKind("TEXT/HTML")).toBe("html");
  });

  it("SVG 走图片那条路，绝不当成页面", () => {
    expect(previewKind("image/svg+xml")).toBe("image");
  });

  it("文本类都落到 text，Markdown 单独一档（要用渲染器而不是 <pre>）", () => {
    expect(previewKind("text/markdown")).toBe("markdown");
    for (const mime of ["text/plain", "text/csv", "text/css", "text/x-python", "application/json", "application/ld+json", "application/xml", "application/yaml"]) {
      expect(previewKind(mime), mime).toBe("text");
    }
  });

  it("媒体与 PDF 各归各的控件", () => {
    expect(previewKind("application/pdf")).toBe("pdf");
    expect(previewKind("image/png")).toBe("image");
    expect(previewKind("audio/mpeg")).toBe("audio");
    expect(previewKind("video/mp4")).toBe("video");
  });

  it("Office、压缩包、二进制一律 unsupported（降级面板，不假装能渲染）", () => {
    for (const mime of [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/zip", "application/octet-stream", "application/msword", "",
    ]) {
      expect(previewKind(mime), mime).toBe("unsupported");
    }
  });

  it("HEIC 这种 image/* 也认成 image（由 <img> 自己决定能不能解码，界面不再分叉判定）", () => {
    expect(previewKind("image/heic")).toBe("image");
  });

  it("isPreviewable 与 kind 同源", () => {
    expect(isPreviewable("text/html")).toBe(true);
    expect(isPreviewable("application/zip")).toBe(false);
  });
});

describe("locksScripts", () => {
  it("上传的文件（in）禁脚本，Agent 产出（out）与未知都放开", () => {
    expect(locksScripts("in")).toBe(true);
    expect(locksScripts("out")).toBe(false);
    expect(locksScripts(undefined)).toBe(false);
  });
});

describe("readableSize", () => {
  it("按 1024 进位，小值保留一位小数", () => {
    expect(readableSize(0)).toBe("0 B");
    expect(readableSize(999)).toBe("999 B");
    expect(readableSize(1024)).toBe("1 KB");
    expect(readableSize(1536)).toBe("1.5 KB");
    expect(readableSize(5 * 1024 * 1024)).toBe("5 MB");
    expect(readableSize(12.5 * 1024 * 1024)).toBe("13 MB");
  });

  it("拿不到大小（NaN / 负数）就空串，不印 NaN B", () => {
    expect(readableSize(Number.NaN)).toBe("");
    expect(readableSize(-1)).toBe("");
  });

  it("文本预览上限是 512KB，和服务端 Range 的取法对得上", () => {
    expect(PREVIEW_TEXT_LIMIT).toBe(512 * 1024);
  });
});
