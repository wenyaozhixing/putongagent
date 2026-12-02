/**
 * 位置（route）——「用户现在在哪」的唯一真相。
 *
 * 这个 App 原来把「打开哪个 agent、停在哪个会话、看哪个子页」只存在 React state 里，而浏览器只看到 `/`。
 * 于是「发布时为了拿新构建而自动刷新一次」（见 connection.ts）之后界面回到首页 —— 看起来像 chat 被关掉了。
 * 浏览器本来就有表达「我在哪」的机制：URL。把它接上，刷新 / 后退 / 深链就都免费拿到，
 * 界面状态也不必再抄一份出来跟浏览器同步（同步缓存迟早要写一堆失效规则）。
 *
 * 形式：`#/`、`#/settings`、`#/a/<agent>/<view>`、`#/a/<agent>/<view>/s/<sessionId>`。
 * 用 hash 而不是 path：静态层不用为深链做 rewrite，Electron / file:// 下也照样工作。
 *
 * 「全部」这一层有两个子页：智能体目录（`#/`）与**平台设置**（`#/settings`）。模型提供商、出站代理、
 * 渠道、运行时目录是全平台共享的一份配置，不属于任何一个智能体，所以放在这里 —— 每个 agent 的
 * 「设置」只放它自己的设置项（见 `views/agent-settings.tsx`）。
 */

export type View = "overview" | "chat" | "schedules" | "settings";

/**
 * 「全部」那一层的子页。
 *
 * `about` / `help` / `legal` 是这次新增的**平台级**页面（不属于任何一个智能体）：条款、隐私、
 * 开源许可与帮助讲的全平台同一件事，挂在某个 agent 下面会让 URL 读起来像是那个 agent 的资产。
 */
export type HomeView = "agents" | "settings" | "about" | "help" | "legal" | "market";

/** `#/legal/<doc>` 的第三层：4 篇随包法务文本 + 随包 NOTICE。 */
export type LegalView = "terms" | "privacy" | "third-party" | "export" | "licenses";

export type Route =
  | { kind: "home"; view: "agents" | "settings" | "about" | "help" | "market" }
  | { kind: "home"; view: "legal"; doc: LegalView }
  | { kind: "agent"; agent: string; view: View; sessionId: string | null };

const VIEWS: readonly View[] = ["overview", "chat", "schedules", "settings"];

export function isView(value: unknown): value is View {
  return typeof value === "string" && (VIEWS as readonly string[]).includes(value);
}

/** 认得出的法务文档 id；认不出的一律回 `terms`（比白屏好）。 */
const LEGAL_VIEWS: readonly LegalView[] = ["terms", "privacy", "third-party", "export", "licenses"];

export function isLegalView(value: unknown): value is LegalView {
  return typeof value === "string" && (LEGAL_VIEWS as readonly string[]).includes(value);
}

/** 坏的转义（裸 `%`）不该让整个界面白屏：解析失败一律当首页。 */
function decode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * 解析 location.hash。**永不抛异常**：认不出来的东西一律回首页，而不是把用户卡在半路。
 */
export function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const parts = raw.split("/").filter((part) => part.length > 0);
  const [head, agentRaw, third, fourth, fifth] = parts;
  // 「全部 → 设置」：平台级配置，不属于任何 agent。
  if (head === "settings") return { kind: "home", view: "settings" };
  // 「全部 → 市场」：市场里的 Agent 还不属于本机，所以它是平台级页面而不是 agent 子页。
  if (head === "market") return { kind: "home", view: "market" };
  // 「全部 → 关于 / 帮助 / 法务」：同样是平台级页面（品牌与主体只有一个，不分 agent）。
  if (head === "about") return { kind: "home", view: "about" };
  if (head === "help") return { kind: "home", view: "help" };
  // `#/legal` 省略文档时给 `terms`：条款是四个入口里最要紧的那个。
  if (head === "legal") return { kind: "home", view: "legal", doc: isLegalView(agentRaw) ? agentRaw : "terms" };
  if (head !== "a" || !agentRaw) return { kind: "home", view: "agents" };
  const agent = decode(agentRaw);
  // 允许省略 view 直接给会话（`#/a/x/s/<id>`），会话总在对话页里。
  if (third === "s") return { kind: "agent", agent, view: "chat", sessionId: fourth ? decode(fourth) : null };
  const view = isView(third) ? third : "overview";
  const sessionId = fourth === "s" && fifth ? decode(fifth) : null;
  return { kind: "agent", agent, view, sessionId };
}

export function formatRoute(route: Route): string {
  if (route.kind === "home") {
    if (route.view === "agents") return "#/";
    // `legal` 带文档 id；其余（settings / about / help）就是一级路径。
    if (route.view === "legal") return `#/legal/${route.doc}`;
    return `#/${route.view}`;
  }
  const base = `#/a/${encodeURIComponent(route.agent)}/${route.view}`;
  return route.sessionId ? `${base}/s/${encodeURIComponent(route.sessionId)}` : base;
}

export function sameRoute(a: Route, b: Route): boolean {
  return formatRoute(a) === formatRoute(b);
}
