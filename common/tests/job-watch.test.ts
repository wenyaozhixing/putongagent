import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("node:fs");
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("watchJobState", () => {
  it("监听建立失败时返回 undefined，而不是让启动流程退出", async () => {
    // fs.watch 的初始建立可能同步抛（ENOSPC / EMFILE / ENOTSUP…）。它只是 UI 加速，
    // 失败必须回落到 5s 对账，不能把整个平台拖下水。
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      return { ...actual, watch: () => { throw Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" }); } };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { watchJobState } = await import("../server/job-watch.js");
    expect(watchJobState(os.tmpdir(), () => {})).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("后台任务文件监听不可用"));
  });

  it("job-state.json 变化时通知一次", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "job-watch-"));
    roots.push(dir);
    const { watchJobState } = await import("../server/job-watch.js");
    let seen = 0;
    const stop = watchJobState(dir, () => { seen += 1; });
    expect(stop).toBeTypeOf("function");
    await writeFile(path.join(dir, "job-state.json"), "{}", "utf8");
    const deadline = Date.now() + 1_000;
    while (seen === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    stop?.();
    expect(seen).toBeGreaterThan(0);
  });
});
