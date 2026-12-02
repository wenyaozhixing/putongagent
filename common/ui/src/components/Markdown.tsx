import { Fragment, memo, type ReactNode } from "react";
import { splitMarkdownBlocks } from "../markdown-blocks";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import type { Components } from "react-markdown";
import { Check, Copy, Eye } from "lucide-react";
import { useState } from "react";
import { useT } from "../i18n/locale";
import { openCodePreview, openLocalPath, openPreviewUrl } from "../preview-store";

/**
 * Renders assistant/user message text as GitHub-flavored Markdown. Kept as its own
 * module so any view that prints free text can share one consistent, safe renderer.
 * Raw HTML is never executed (react-markdown escapes it by default).
 *
 * `remark-breaks` makes a single newline render as a hard line break (chat semantics):
 * agents write lists as "1 …\n2 …\n3 …" without blank lines or `.`-numbered markers,
 * and plain GFM would fold that whole block into one run-on paragraph.
 */

/** One code block copy button (memoized so re-renders don't reset hover state per key). */
const CodeBlock = memo(({ language, children }: { language?: string; children?: React.ReactNode }) => {
  const t = useT();
  const [copied, setCopied] = useState(false);
  /**
   * HTML / SVG 代码块的「预览」：右边抽屉里按浏览器的方式画出来。
   *
   * 为什么这个按钮走**模块 store** 而不是 props 回调：`CodeBlock` 的渲染结果被 `blockCache` 缓存，
   * 缓存的键只有块文本。传进来的回调会被冻在缓存里的那个 element 上——切了会话再也改不掉。
   * 详见 `preview-store.ts`。
   */
  const [previewing, setPreviewing] = useState<"idle" | "busy" | "failed">("idle");
  const text = String(children ?? "").replace(/\n$/, "");
  const canPreview = language === "html" || language === "svg";
  const preview = async () => {
    setPreviewing("busy");
    try {
      await openCodePreview(text, language ?? "html");
      setPreviewing("idle");
    } catch {
      setPreviewing("failed");
      setTimeout(() => setPreviewing("idle"), 2000);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch { /* clipboard unavailable */ }
  };
  return (
    <div className="md-codeblock">
      <div className="md-codeblock-head">
        <span>{language || "code"}</span>
        <div className="md-codeblock-actions">
          {canPreview && (
            <button
              type="button"
              className="md-copy md-preview"
              onClick={() => void preview()}
              disabled={previewing === "busy"}
              aria-label={t("preview.open")}
              title={previewing === "failed" ? t("preview.failed.title") : t("preview.open")}
            >
              <Eye size={12} />
              {previewing === "failed" ? t("preview.failed.short") : t("preview.open")}
            </button>
          )}
          <button type="button" className="md-copy" onClick={() => void copy()} aria-label={t("copy.code")}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? t("copy.copied") : t("copy.copy")}
          </button>
        </div>
      </div>
      <pre><code className={language ? `language-${language}` : undefined}>{children}</code></pre>
    </div>
  );
});

/**
 * `react-markdown` 默认只放行 `https?|ircs?|mailto|xmpp`，`file:` 会被替换成空串——于是
 * "点本机路径进抽屉"那条路会静默失效（链接还在、`href` 已经是空的了）。
 *
 * 只对 file: 例外，其余一律交回默认实现：自己重写一遍协议判定就是第二张表，像 "a?b:c" 这种
 * 相对链接的边界（问号、井号、斜杠在冒号前就不算协议）抄漏一条就会把正常链接洗成空串。
 */
function transformUrl(value: string): string {
  return value.toLowerCase().startsWith("file:") ? value : defaultUrlTransform(value);
}

/** 带修饰键的点击是"我要新标签"，放行浏览器默认行为。 */
function modified(event: React.MouseEvent): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

const components: Components = {
  code({ className, children, ...props }) {
    const match = /language-(\w+)/.exec(className || "");
    const text = String(children ?? "");
    const isBlock = text.includes("\n");
    if (isBlock || match) {
      return <CodeBlock language={match?.[1]}>{children}</CodeBlock>;
    }
    return <code className="md-inline-code" {...props}>{children}</code>;
  },
  /**
   * 链接点开就进右侧抽屉（用户 2026-11-16：「agent 给我返回一个网址，我一点就可以在右侧预览」）。
   *
   * 三种链接：
   * - `http(s)://` → 抽屉里嵌那个页面（对方禁止被内嵌时抽屉给「在新标签打开」的出路）；
   * - `file:///abs/path` → 文件夹直接在本机文件管理器里打开，文件进抽屉预览（服务端只接受回环请求）；
   * - 其它（锚点、相对路径）→ 原样不动，别再给一个点了没反应的样子。
   *
   * 按住 Ctrl/Cmd/Shift 或中键点击时交出默认行为：那是用户明确要新标签，不该被我们拦下。
   * `target="_blank"` 保留：中键 / 右键「在新标签打开」仍然走浏览器原生那条路。
   */
  a({ href, children }) {
    if (!href) return <a>{children}</a>;
    if (href.startsWith("file://")) {
      const path = decodeURIComponent(href.replace(/^file:\/\//, ""));
      return <a href={href} onClick={(event) => { if (modified(event)) return; event.preventDefault(); void openLocalPath(path); }}>{children}</a>;
    }
    if (!href.startsWith("http")) return <a href={href}>{children}</a>;
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        onClick={(event) => { if (modified(event)) return; event.preventDefault(); void openPreviewUrl(href); }}
      >
        {children}
      </a>
    );
  },
  /**
   * 表格外面套一层横向滚动壳：宽表（4 列以上）在 1080px 列宽里会溢出，裸 `<table>`
   * 想横向滚动只能写成 `display:block`，那会让窄表不再铺满列宽、滚动偏移还会跟
   * 首列的 `padding-left:0` 打架。这层壳把滚动交给容器，表格自己仍是真正的表格盒。
   */
  table({ children }) {
    return <div className="md-table-scroll"><table>{children}</table></div>;
  },
};

/**
 * 逐块渲染结果的缓存。
 *
 * 流式回答时每个 delta 都让这条消息整段重渲染；不分块的话，`react-markdown` 每次都要把**全文**
 * 重新解析一遍（实测 10KB 正文一次 40–70ms，正文越长越慢），于是「回答越长、输入越滞」。按块
 * 切开之后只有正在追加的最后一块需要重新解析，前面的块直接命中这里。
 *
 * 键就是块的原文：同样的块永远得到同样的渲染结果，跨消息、跨会话切换都能复用。
 */
const blockCache = new Map<string, ReactNode>();
/** 上限只为别让一次长会话把内存顶起来；超了就整表清空（命中率会自己回来）。 */
const BLOCK_CACHE_MAX = 4000;

function renderBlock(text: string): ReactNode {
  const hit = blockCache.get(text);
  if (hit !== undefined) return hit;
  const node = (
    <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={components} urlTransform={transformUrl}>
      {text}
    </ReactMarkdown>
  );
  if (blockCache.size >= BLOCK_CACHE_MAX) blockCache.clear();
  blockCache.set(text, node);
  return node;
}

const MarkdownBlock = memo(({ text }: { text: string }) => <>{renderBlock(text)}</>);

/**
 * 不走块缓存的渲染（预览抽屉专用）。
 *
 * `blockCache` 缓存的是**渲染好的 element**，键只有块文本：抽屉里的大段 Markdown 与对话里某段
 * 一字不差时会命中同一条，拿回来的 element 带着当时那份 props（例如代码块里冻住的回调）。
 * 抽屉一次只渲染一份文档、也没有逐分片重渲，不需要这层缓存。
 */
export const MarkdownUncached = memo(({ text }: { text: string }) => (
  <div className="md-body">
    <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={components} urlTransform={transformUrl}>{text}</ReactMarkdown>
  </div>
));

export const Markdown = memo(({ text }: { text: string }) => (
  <div className="md-body">
    {splitMarkdownBlocks(text).map((block, index) => (
      // 块文本已包含分隔空行；用下标做 key 是安全的——块只会从尾部增长或整体替换。
      <Fragment key={index}><MarkdownBlock text={block} /></Fragment>
    ))}
  </div>
));
