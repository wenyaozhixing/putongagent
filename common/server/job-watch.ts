import { watch, type FSWatcher } from "node:fs";

/**
 * 监听数据根下的 `jobs.json` / `job-state.json` 变化。
 *
 * 这只是一个**延迟优化**：真正的兜底是 5s 对账循环。所以 `fs.watch` 建立失败（Linux inotify 上限
 * ENOSPC、网络/overlay 目录 EACCES/ENOTSUP、Windows 句柄问题）必须在这里吞掉并返回 `undefined`，
 * 而不是把异常抛回 `main()`——那会让整个平台在启动时退出，只为了一个「徽标早 5 秒出现」的优化。
 *
 * 与 `fs.watch` 的异步 `error` 事件不同，初始建立阶段的失败是**同步抛**的；`.on("error")` 接不到。
 * 返回值是取消监听的函数；调用方不关心时可以直接丢弃。
 */
export function watchJobState(root: string, onChange: () => void): (() => void) | undefined {
  let watcher: FSWatcher;
  try {
    watcher = watch(root, { persistent: false }, (_event, filename) => {
      if (filename !== "jobs.json" && filename !== "job-state.json") return;
      onChange();
    });
  } catch (error) {
    console.warn(`[warn] 后台任务文件监听不可用（回落到 5s 对账）：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  watcher.on("error", (error) => console.warn(`[warn] 后台任务文件监听失效（回落到 5s 对账）：${error instanceof Error ? error.message : String(error)}`));
  watcher.unref();
  return () => watcher.close();
}
