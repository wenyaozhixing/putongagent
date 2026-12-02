/**
 * 把一个 Blob 交给浏览器落盘。
 *
 * 用临时 `<a download>` 而不是 `window.open`：后者会被弹窗拦截，且文件类型交给浏览器猜。
 * 用完立刻撤掉 URL，避免整份导出内容被内存一直持有。
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
