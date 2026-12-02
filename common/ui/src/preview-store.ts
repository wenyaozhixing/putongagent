import { useSyncExternalStore } from "react";
import { api } from "./api";

/**
 * 抽屉里正在看的东西 + 抽屉的开合。
 *
 * 为什么是**模块级 store** 而不是 React context 或 props：
 *
 * - 回答里的代码块要能自己发起预览，而 `Markdown` 的渲染结果被模块级 `blockCache` 缓存
 *   （见 `components/Markdown.tsx`）——一旦把 `openPreview` 当 props 传进 `CodeBlock`，缓存里的
 *   element 会把**第一次渲染时那个会话的闭包**冻结下来，切了会话点「预览」打到旧会话去；
 * - context 反过来又太"热"：流式回答每来一个分片 provider value 变一次，等于把整段对话里所有
 *   已挂载的代码块重渲染一遍（正是 `blockCache` 花力气避免的卡顿）。
 *
 * 模块 store 两边都不碰：组件从 store 里取"现在开着什么"，写入走 `openCodePreview` 这类动作，
 * 订阅用 `useSyncExternalStore`（快照是同一个对象引用，不会无意义重渲）。
 */
export interface PreviewTarget {
  /**
   * 消息上的附件、回答里的代码块（临时寄存器里的一份页面）、Agent 做的面板（`panels/<id>/`），
   * 或**这台电脑上的任意文件 / 任意网址**（用户 2026-11-16：「抽屉就是一个预览框」）。
   */
  source: "attachment" | "snippet" | "panel" | "file" | "url";
  /** 附件所属会话；代码块、面板、本机文件、网址都用不到（它们不是会话的东西）。 */
  sessionId: string;
  /** 附件所属 Agent。抽屉**按 Agent 分桶**：每个 Agent 各记自己那份，切回来原样还原（没开过就是关着）。 */
  agent?: string;
  /** 附件 id（平铺文件名）；面板时是面板 id（`panels/<id>/` 的目录名）。 */
  id?: string;
  name: string;
  mime: string;
  /** 上传（`in`）还是 Agent 产出（`out`）：决定是否禁脚本。 */
  direction?: "in" | "out";
  /** 代码块预览已经拿到的临时地址。 */
  url?: string;
  /** 面板入口文件（单段文件名），缺省 `index.html`。只有 `source: "panel"` 用。 */
  entry?: string;
  /** 本机绝对路径。只有 `source: "file"` 用（`mime` 由服务端 `/api/local-file/meta` 给）。 */
  filePath?: string;
  /** 外部网址。只有 `source: "url"` 用。 */
  href?: string;
}

/**
 * 每个 Agent 一份「现在开着什么」：切智能体不再把抽屉带过去，切回来各自还原。
 *
 * **一条桶是一串历史，不是一个位置**（用户 2026-11-29：「进去之后只能一路往前，回不去」）：
 * 抽屉里点链接 / 点另一个文件都是「导航」——压栈，能后退、能前进，像浏览器那样。
 * 顶栏的「打开/关闭」仍然是「关掉」：关掉不丢历史，重新打开还是原来那份（下面 `close/open` 的分工）。
 *
 * 桶的 key 是 Agent 名；代码块预览（`snippet`）没有归属，落到 `activeAgent` 那一桶——
 * 它是「当前这一页属于谁」，由 Chat 视图挂载时写进来（`setActiveAgent`）。
 */
interface Bucket { stack: PreviewTarget[]; index: number; open: boolean }

/** 历史条数上限：一条链接就是一帧目标对象，30 条足够「回去看看刚才那份」，不无限长。 */
export const MAX_PREVIEW_HISTORY = 30;

const buckets = new Map<string, Bucket>();
let activeAgent = "";
const listeners = new Set<() => void>();
/** `useSyncExternalStore` 比较的是快照引用：每次通知前清空，同一次通知里同一个 key 只建一个对象（否则无限重渲）。 */
const snapshots = new Map<string, PreviewTarget | null>();
const navSnapshots = new Map<string, PreviewNav>();

/** Agent 名为空（还没加载出会话、或非 Agent 页面）时用一个兜底桶。 */
const keyOf = (agent?: string): string => agent || activeAgent || "*";

/** 「能不能后退/前进」：两个布尔，与当前目标分开取（目标变了才需要换 key 重挂 iframe）。 */
export interface PreviewNav { canBack: boolean; canForward: boolean }

/** 同一个东西连点两次不该在历史里留两格（否则第一次「后退」看着像点了没反应）。 */
function sameTarget(a: PreviewTarget | undefined, b: PreviewTarget): boolean {
  if (!a) return false;
  return a.source === b.source && a.sessionId === b.sessionId && a.id === b.id
    && a.filePath === b.filePath && a.href === b.href && a.url === b.url && a.entry === b.entry;
}

function emit(): void {
  snapshots.clear();
  navSnapshots.clear();
  for (const listener of [...listeners]) listener();
}

function snapshotOf(key: string): PreviewTarget | null {
  const cached = snapshots.get(key);
  if (cached !== undefined) return cached;
  const bucket = buckets.get(key);
  const value = bucket?.open ? bucket.stack[bucket.index] ?? null : null;
  snapshots.set(key, value);
  return value;
}

function navOf(key: string): PreviewNav {
  const cached = navSnapshots.get(key);
  if (cached !== undefined) return cached;
  const bucket = buckets.get(key);
  const value: PreviewNav = { canBack: !!bucket?.open && bucket.index > 0, canForward: !!bucket?.open && bucket.index < bucket.stack.length - 1 };
  navSnapshots.set(key, value);
  return value;
}

export const previewStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  /** 当前页属于哪个 Agent：只影响后续 open/close 的默认桶，不改任何桶里的内容，所以不通知。 */
  setActiveAgent(agent: string): void {
    activeAgent = agent;
  },
  /** 必须是稳定引用：`useSyncExternalStore` 比较的是它（同一个 key 在同一次通知内返回同一个对象）。 */
  get(agent?: string): PreviewTarget | null {
    return snapshotOf(keyOf(agent));
  },
  /**
   * 打开一份新目标 = 在历史里往前走一步（前面那条留在 back 里）。
   * 与当前那份完全一样时不压栈，只当一次「重新指到它」。
   */
  open(target: PreviewTarget): void {
    const key = keyOf(target.agent);
    const bucket = buckets.get(key);
    // 同一份（包括「关掉之后再点回来」）：只把抽屉重新打开，**历史原样保留**。
    if (bucket && sameTarget(bucket.stack[bucket.index], target)) {
      if (!bucket.open) { buckets.set(key, { ...bucket, open: true }); emit(); }
      return;
    }
    // 新的一份：压栈（从中间往回翻过又点新东西时，前面那段被新分支取代，与浏览器一致），超出上限去头。
    const stack = [...(bucket ? bucket.stack.slice(0, bucket.index + 1) : []), target].slice(-MAX_PREVIEW_HISTORY);
    buckets.set(key, { stack, index: stack.length - 1, open: true });
    emit();
  },
  /** 后退一格。已经在最前面就不动（不发通知）。 */
  back(agent?: string): void {
    const key = keyOf(agent);
    const bucket = buckets.get(key);
    if (!bucket?.open || bucket.index <= 0) return;
    buckets.set(key, { ...bucket, index: bucket.index - 1 });
    emit();
  },
  /** 前进一格。 */
  forward(agent?: string): void {
    const key = keyOf(agent);
    const bucket = buckets.get(key);
    if (!bucket?.open || bucket.index >= bucket.stack.length - 1) return;
    buckets.set(key, { ...bucket, index: bucket.index + 1 });
    emit();
  },
  /**
   * 关掉抽屉：**只收起，不抹历史**——关掉再点同一个文件，还是原来那一串（用户 2026-11-29）。
   * 已经关着再关一次不发通知（否则订阅方会为一次空操作重渲）。
   */
  close(agent?: string): void {
    const key = keyOf(agent);
    const bucket = buckets.get(key);
    if (!bucket?.open) return;
    buckets.set(key, { ...bucket, open: false });
    emit();
  },
};

export function usePreviewTarget(agent?: string): PreviewTarget | null {
  const key = keyOf(agent);
  return useSyncExternalStore(
    previewStore.subscribe,
    () => snapshotOf(key),
    () => snapshotOf(key),
  );
}

/** 「能不能后退/前进」：单独一个 hook，因为目标变了才需要重挂 iframe，导航状态变了只需要重画两个按钮。 */
export function usePreviewNav(agent?: string): PreviewNav {
  const key = keyOf(agent);
  return useSyncExternalStore(
    previewStore.subscribe,
    () => navOf(key),
    () => navOf(key),
  );
}

/**
 * 切会话时，抽屉里的东西要不要关。抽成纯函数只为可测（三条分支都有过真实 bug）。
 *
 * - 会话还没加载完（`openTab` 会把 `tab.session` 置空）：**不关**，那不是「换了会话」；
 * - 换到另一个 Agent：**不关**——抽屉已按 Agent 分桶，这份压根不在对面那桶里（`current` 只会是同一桶的）；
 * - 同一个 Agent 内换了会话：附件关（那个附件属于上一个会话，留着等于看串了）；面板**不关**——
 *   面板跟 Agent 走，不属于任何会话，换话题不代表不想接着看那块屏。
 */
export function shouldClosePreviewForSession(
  current: PreviewTarget | null,
  session: { id: string; agent: string } | null,
): boolean {
  if (!current || current.source !== "attachment" || !session) return false;
  if (current.agent && current.agent !== session.agent) return false;
  return current.sessionId !== session.id;
}

/**
 * 代码块「预览」：先把这段 HTML 换成服务端的一次性地址，再开抽屉。
 *
 * 不走 `srcdoc`：`srcdoc` 继承父页的 CSP（生产界面是 `script-src 'self'`），而沙箱 iframe 是不透明
 * 源、`'self'` 永不匹配 —— 脚本和外链图片会被静默拦掉，偏偏开发态（vite 不带那条 CSP）看起来正常。
 */
export async function openCodePreview(html: string, language: string): Promise<void> {
  // 一律当 HTML 文档送：SVG 源码在 HTML 文档里同样会渲染，而 `image/svg+xml` 走的是 `<img>` 那条路，
  // 拿不到 saframe 的排版上下文（也没有脚本）。
  const created = await api.previews.create(html, language === "svg" ? "snippet.svg.html" : "snippet.html");
  previewStore.open({
    source: "snippet",
    sessionId: "",
    name: language === "svg" ? "snippet.svg.html" : "snippet.html",
    mime: "text/html",
    url: created.url,
  });
}

/**
 * 在抽屉里打开一个外部网址（用户 2026-11-16：「agent 给我返回一个网址，我一点就可以在右侧预览」）。
 *
 * **先问服务端这个地址能不能嵌**（用户 2026-11-29：「抽屉里打不开的网址，默认用浏览器的新 tab 页打开」）：
 * 被对方拒框的页面在 iframe 里就是一张空白，浏览器不给任何信号（`onload` 照样立刻触发），用户看到的是
 * “点了没反应”。所以能嵌才进抽屉，明确拒框的直接开新标签。
 *
 * 问不到结论（服务端探测超时、网络抖动）时**照旧进抽屉**：那条路至少有「在新标签打开」的按钮，
 * 比什么都不发生强。
 *
 * 落 `activeAgent` 那一桶（不传 `agent`）：网址不属于任何一个附件会话。
 */
export async function openPreviewUrl(href: string): Promise<void> {
  const trimmed = href.trim();
  if (!/^https?:\/\//i.test(trimmed)) return;
  const target = urlTarget(trimmed);
  if (!target) return;
  const embeddable = await canEmbed(trimmed);
  if (!embeddable) {
    window.open(trimmed, "_blank", "noopener,noreferrer");
    return;
  }
  previewStore.open(target);
}

/** 服务端说这个网址拒绝被嵌 → `false`；拿不到结论（异常、超时）→ `true`（照旧进抽屉）。 */
async function canEmbed(href: string): Promise<boolean> {
  try {
    const verdict = await api.previews.embed(href);
    return verdict.embeddable;
  } catch {
    return true;
  }
}

/** 网址 → 抽屉目标（`https://`、`file:///` 两条都收）。
 *
 * `file:///` 走本机文件那条路（服务端 `/api/local-file`，只接受回环请求）：预览页里的相对链接
 * 与绝对路径都该在同一个抽屉里看到，而不是先弹一个“打不开”的新标签。
 */
export function urlTarget(href: string): PreviewTarget | null {
  const trimmed = href.trim();
  if (/^file:\/\//i.test(trimmed)) {
    const filePath = decodeURIComponent(trimmed.replace(/^file:\/\//, ""));
    if (!filePath) return null;
    const base = filePath.split("/").filter(Boolean).pop() ?? filePath;
    return { source: "file", sessionId: "", name: base, mime: "", filePath };
  }
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let name = trimmed;
  try {
    const parsed = new URL(trimmed);
    name = `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch { /* 保留原文当标题 */ }
  return { source: "url", sessionId: "", name, mime: "text/html", href: trimmed };
}

/**
 * 预览这台电脑上的一个文件（`GET /api/local-file`，只接受本机请求）。
 *
 * `mime` 留空：真正的类型由服务端 `/api/local-file/meta` 给——界面按扩展名再判一次就是第二张表，
 * 早晚与服务端漂移（同 `preview.ts` 顶部那条注释）。
 */
export function openLocalFile(filePath: string, name?: string): void {
  const trimmed = filePath.trim();
  if (!trimmed) return;
  const base = trimmed.split("/").filter(Boolean).pop() ?? trimmed;
  previewStore.open({ source: "file", sessionId: "", name: name || base, mime: "", filePath: trimmed });
}

/**
 * 回答里的 `file:///…` 链接点了怎么办：**是文件夹就直接在文件管理器里打开**，是文件才进抽屉（用户
 * 2026-11-21：「chat 里打不开文件夹，改为点击直接打开本地文件夹目录」）。
 *
 * 以前一律走抽屉，而目录在浏览器里没有「预览」这回事——服务端 `GET /api/local-file` 对目录回 400，
 * 用户看到的是「预览失败」。"这是不是一个目录"只由服务端 `stat` 判（`/api/local-file/meta`），界面
 * 不按结尾斜杠或扩展名猜。
 *
 * meta 取不到（文件没了 / 页面是从别的电脑打开的）就交给抽屉：它会把「文件已不在」或「非本机」
 * 如实说出来，比点了没反应好。
 */
export async function openLocalPath(filePath: string): Promise<void> {
  const trimmed = filePath.trim();
  if (!trimmed) return;
  try {
    const meta = await api.localFile.meta(trimmed);
    if (meta.isDirectory) {
      await api.localFile.open(meta.path || trimmed);
      return;
    }
    openLocalFile(meta.path || trimmed);
  } catch {
    openLocalFile(trimmed);
  }
}

/**
 * 打开一个面板（`panels/<id>/`，设计 32）。
 *
 * 有意不走 `api.*`：面板不需要临时寄存器，也不需要任何服务端准备——文件本来就在工作区里，`src`
 * 直接指向那四条只读路由。`sessionId` 留空：面板跟 Agent 走，不属于任何一个会话（切话题不该把它关掉）。
 */
export function openPanel(agent: string, panel: { id: string; title: string; entry: string }): void {
  previewStore.open({ source: "panel", sessionId: "", agent, id: panel.id, name: panel.title || panel.id, mime: "text/html", entry: panel.entry });
}
