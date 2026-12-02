/**
 * 轮询结果的相等判定：内容没变就返回 true，调用方可以保住旧引用，React 也就不会重渲染。
 *
 * 为什么要比整份 JSON 而不是挑几个字段：运行时目录 / 批次视图有十几层可选字段，手挑字段漏一个
 * 就会出现「后端说已经好了、界面却不动」——那是最难查的一类 bug。一次 300KB 的 `stringify`
 * 在浏览器里约 2ms，换来的是省掉整棵工作区的重渲染，而后者才是每 5 秒一次的那种卡。
 *
 * 两侧都来自同一个接口的序列化结果，键顺序一致，所以逐字比较是安全的。
 */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}
