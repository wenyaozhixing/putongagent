/**
 * 把一段 Markdown 切成「可以各自独立渲染」的块，用来逐块记忆化渲染结果。
 *
 * 为什要么这么做：流式回答的每个 delta 都会重渲染正在变长的那条消息，而 `react-markdown` 每次
 * 都要把**全文**重新解析一遍——回答越长越卡，这正好是用户能感觉到的那种卡。按块切开之后，只有
 * 最后一块（正在追加的那段）需要重新解析，前面的块直接命中缓存。
 *
 * 切分规则（宁可不切，也不能切错）：
 * - 只在**围栏代码块之外**的空白行处切；
 * - 下一块以列表项 / 表格行 / 引用 / 缩进行开头时**并回上一块**——这些行在 Markdown 里是「上一个
 *   块的延续」（松散列表、表格中间的空白行），切开就会让列表重新编号、表格断成两张；
 * - 全文出现引用式链接定义或脚注定义时**整篇不切**：它们的定义可以在任何一块里，切开会导致
 *   本来能识别的 `[文字][引用]` 变成纯文本。
 *
 * 不变式：`splitMarkdownBlocks(text).join("") === text`（切分不增删任何字符）。
 */

/** 能延续上一块的行首标记（列表项、表格行、引用、缩进续行）。行首空白一律算延续。 */
const CONTINUATION = /^(\s|[-*+][ \t]|\d+[.)][ \t]|\||>)/;
/** 围栏代码块的开合标记（``` 或 ~~~，可带语言）。 */
const FENCE = /^(```+|~~~+)/;
/** 引用式链接 / 脚注定义：只出现在一处、却要影响别处的解析，所以整篇不切。 */
const CROSS_BLOCK_DEFINITION = /^ {0,3}(\[[^\]]+\]:|\[\^[^\]]+\]:)/m;

export function splitMarkdownBlocks(text: string): string[] {
  if (!text) return [];
  if (CROSS_BLOCK_DEFINITION.test(text)) return [text];

  // 第一步：按围栏外的空白行粗切，空白行留在**前一块的末尾**（保证 join 后与原文逐字一致）。
  const chunks: string[] = [];
  let buffer = "";
  let fence: string | null = null;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    // `"a\n".split("\n")` 末位是空元素：原文里并没有这一行，算进来就等于凭空加了一个换行。
    if (index === lines.length - 1 && line === "") break;
    const trimmed = line.trimStart();
    const opening = FENCE.exec(trimmed);
    if (opening) {
      const marker = opening[1]![0]!;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      buffer += `${line}\n`;
      continue;
    }
    if (fence === null && line.trim() === "") {
      buffer += `${line}\n`;
      chunks.push(buffer);
      buffer = "";
      continue;
    }
    buffer += `${line}\n`;
  }
  if (buffer) chunks.push(buffer);

  // 第二步：把「延续上一块」的块并回去；开头的空白行块永远并回上一块。
  const blocks: string[] = [];
  for (const chunk of chunks) {
    const head = chunk.replace(/^\n+/, "");
    const previous = blocks.length - 1;
    if (previous >= 0 && (head === "" || CONTINUATION.test(head))) {
      blocks[previous] += chunk;
      continue;
    }
    blocks.push(chunk);
  }
  return blocks;
}
