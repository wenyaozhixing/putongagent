import { afterEach, describe, expect, it, vi } from "vitest";
import { openLocalPath, previewStore } from "./src/preview-store";

/**
 * 回答里 `file:///…` 链接点了之后走哪条路（用户 2026-11-21：「chat 里打不开文件夹，修改为点击直接
 * 打开本地文件夹目录」）。
 *
 * 判据只有两条：**文件夹**不进抽屉、交给本机系统（文件管理器）；**文件**照旧进抽屉预览。
 * 「这是不是目录」只由服务端 `/api/local-file/meta` 判——界面不按结尾斜杠或扩展名猜。
 */
const respond = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify({ data: body }), { status, headers: { "content-type": "application/json" } });

function stubFetch(handler: (url: string) => Response): { url: string; init?: RequestInit }[] {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url);
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  previewStore.close();
});

describe("file:/// 链接：文件夹进文件管理器，文件进抽屉", () => {
  it("文件夹：POST /api/local-file/open，抽屉不动", async () => {
    const dir = "/home/u/Desktop/剪映音色克隆";
    const calls = stubFetch((url) => url.includes("/api/local-file/meta")
      ? respond({ path: dir, name: "剪映音色克隆", mime: "", size: 0, mtime: 1, etag: "", isDirectory: true })
      : respond({ opened: true, path: dir }));

    await openLocalPath(dir);

    expect(calls.map((call) => call.url)).toEqual([
      `/api/local-file/meta?path=${encodeURIComponent(dir)}`,
      "/api/local-file/open",
    ]);
    expect(JSON.parse(String(calls[1]!.init!.body))).toEqual({ path: dir });
    expect(previewStore.get()).toBe(null);
  });

  it("文件：照旧进抽屉预览，不走 open", async () => {
    const file = "/tmp/方案.md";
    const calls = stubFetch(() => respond({ path: file, name: "方案.md", mime: "text/markdown", size: 3, mtime: 1, etag: "e", isDirectory: false }));

    await openLocalPath(file);

    expect(previewStore.get()).toMatchObject({ source: "file", filePath: file, name: "方案.md" });
    expect(calls.every((call) => !call.url.includes("/api/local-file/open"))).toBe(true);
  });

  it("meta 取不到（文件没了 / 页面从别的电脑打开）：交给抽屉如实说，而不是点了没反应", async () => {
    const file = "/tmp/已删除.md";
    stubFetch(() => respond({ error: "file not found" }, 404));

    await openLocalPath(file);

    expect(previewStore.get()).toMatchObject({ source: "file", filePath: file });
  });
});
