/**
 * The one line a user sees when a model call fails.
 *
 * Provider and SDK error text is written for whoever *wires up* the SDK, not for the person waiting
 * on a turn. The worst offender is the pi/OpenAI wording for a transport timeout:
 *
 *   "Request timed out. Node.js fetch timed out waiting for response headers; configure a matching
 *    undici fetch and fetchOptions.dispatcher with an Agent whose headersTimeout is at least the SDK
 *    timeout."
 *
 * That advice is about a *configuration mismatch* and it is wrong here: the platform deliberately
 * lets the transport (120s headers, `network.ts`) fail before the SDK budget so pi's own backoff can
 * retry, and the SDK's own timeout is never set (it stays at its 600s default). What actually
 * happened is that upstream sent nothing for two minutes. Shown verbatim, the message sends the
 * reader to the wrong layer and tells them to fix something that is not broken.
 *
 * So: translate the known shapes into plain language, keep them short, and leave the raw text to the
 * log (`[net]` request traces in `network.ts`, plus the raw wording logged where a turn fails).
 * Anything unrecognised is passed through untouched — inventing a cause is worse than showing the
 * original.
 */
export interface ModelErrorRule {
  match: RegExp;
  text: string;
}

export const MODEL_ERROR_RULES: ModelErrorRule[] = [
  {
    // 「没配密钥」是用户唯一能自己修好的一类，所以它必须点名去哪里填——SDK 给的是 `/login`
    // 加一个本机 docs 路径，那是说给接线的人听的，用户照做不了。
    match: /no api key|api[ _-]?key (?:is )?not (?:set|found|configured|provided)|missing (?:api[ _-]?key|credentials?)/i,
    text: "这个模型还没有配置 API 密钥：到「设置 → 模型提供商」为它填写密钥后重新发送",
  },
  {
    match: /invalid api key|incorrect api key|unauthorized|\b40[13]\b|invalid[^.]{0,20}(?:token|credential)|authentication/i,
    text: "模型提供商没有接受这个密钥：可能已失效、被撤销，或没有该模型的权限，到「设置 → 模型提供商」核对后重新发送",
  },
  {
    match: /model[^.]{0,40}(?:does not exist|not found|not available)|invalid model|no such model|do not have access to (?:the )?model|模型不存在/i,
    text: "所选模型在提供商那边不存在或不可用：到「设置 → 模型提供商」确认模型名，或换一个模型",
  },
  {
    match: /context (?:window|length)|too many tokens|maximum context|prompt is too long|token limit/i,
    text: "这轮内容超过了模型一次能读的长度：新建一段对话，或减少附件后重试",
  },
  {
    match: /insufficient (?:quota|balance|credit)|exceeded your current quota|\bbilling\b|payment required|\b402\b/i,
    text: "模型提供商的账户额度不足或已停用：在提供商的用量页面处理后重新发送",
  },
  {
    // 图片格式被端点拒掉：CommandCode 回 400 `Only https image URLs are fetched … Send a public
    // https image URL, or the image inline as a base64 data URL: data:image/png;base64,…`——
    // 它只收 png/jpeg/webp。不认这一类的话用户看到的是「没能识别出具体原因」，而这其实一句话
    // 就能说清（这张是 gif，换 png/jpg 重存）。平台侧 `tool-image-guard.ts` 会先转格式，这里
    // 兜的是它转不动、或图是用户在输入框里直接贴的情形。
    match: /only https image urls|image_url part in a message/i,
    text: "模型提供商不收这张图片的格式（只收 png / jpg / webp）：把图另存为 png 或 jpg 后重新发送",
  },
  {
    // 上游按「本轮新增几张图」硬卡：`This turn adds 9 images …; … takes at most 8 new images per turn`。
    // 与格式那条不同，用户在界面上什么都可以不改，只要少发几张。平台侧 `tool-image-guard.ts` 会先
    // 把较早的图换成说明；走到这里意味着那次削的还不够（端点上限比平台默认更小）、或者图是用户直接贴的。
    match: /takes at most \d+ (?:new )?images|too many images|adds \d+ images/i,
    text: "这次带的图片超过了模型一轮能收的上限：少发几张，或先说明问题再单独发对应的图",
  },
  {
    // 平台自己的「长时间没有进展」判据（见 pi-sdk 适配器的空闲看门狗）。
    match: /no progress for \d+|no output for \d+|timed out after \d+|stalled/i,
    text: "运行时长时间没有任何进展，本轮已中止：重新发送即可；反复出现时换一个运行时或模型",
  },
  {
    // undici's header budget — the case this whole module exists for.
    match: /timed out waiting for response headers|UND_ERR_HEADERS_TIMEOUT/i,
    text: "上游长时间没有返回响应头：连接是通的，但对方一直没有开始响应，已断开重试（网络或对方网关的问题，不是模型算得慢）",
  },
  {
    // A stream that started and then went silent — the inactivity budget, not the header one.
    match: /UND_ERR_BODY_TIMEOUT|body timeout|terminated|stream (?:closed|ended) prematurely/i,
    text: "上游的响应流中途停了：已经开始返回，但长时间没有新内容，已断开重试",
  },
  {
    match: /connection error|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up/i,
    text: "与上游的连接被中断，已重试",
  },
  {
    match: /fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i,
    text: "连不上上游服务（网络或代理不可达），已重试",
  },
  {
    match: /^(?:429|5\d\d)\b|rate limit|too many requests|overloaded/i,
    text: "上游繁忙或限流，已重试",
  },
];

/**
 * 技术噪声：SDK 和 CLI 习惯在报错后面追加「怎么办」——`Use /login to …`、`See: C:\…\docs\providers.md`。
 * 那是写给接线的人看的，在界面上只会把用户引到本机路径上，所以整行丢掉。
 */
const ADVICE_LINE = /^\s*(?:see\b|use\s|run\b|please\b|install\b|docs?\b|read\b)/i;
/** 本机绝对路径（安装目录、docs 文件）：界面上不出现，排障要的时候在日志里。 */
const LOCAL_PATH = /(?:\b[A-Za-z]:\\[^\s"',;]+|\/(?:home|Users|opt|usr|var|tmp)\/[^\s"',;]+)/g;
/** 同上，但**非全局**：`test()` 带 `g` 会记住 `lastIndex`，连续判定时会漏。 */
const HAS_LOCAL_PATH = /(?:\b[A-Za-z]:\\|\/(?:home|Users|opt|usr|var|tmp)\/)/;

/**
 * 未知报错的兜底：去掉路径与「照做这些命令」的建议行，压成一句，够长就截断。
 *
 * 只做减法，不改写——不认识的报错照原样给，编一个原因是更坏的结果。
 */
export function scrubTechnicalNoise(raw: string): string {
  const kept = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !ADVICE_LINE.test(line) && !/\.md\b/.test(line) && !HAS_LOCAL_PATH.test(line));
  const joined = kept.join(" ").replace(LOCAL_PATH, "").replace(/\s+/g, " ").trim();
  return joined.length > 300 ? `${joined.slice(0, 300)}…` : joined;
}

/**
 * Rewrite a known SDK/provider error into plain Chinese; return the scrubbed input otherwise.
 *
 * A matching rule wins outright: the original sentence is usually the misleading part, so appending
 * it would defeat the purpose.
 */
export function humanizeModelError(message: string | undefined | null): string {
  const raw = typeof message === "string" ? message.trim() : "";
  if (!raw) return "模型调用失败（没有给出原因）";
  const rule = MODEL_ERROR_RULES.find((candidate) => candidate.match.test(raw));
  if (rule) return rule.text;
  const scrubbed = scrubTechnicalNoise(raw);
  return scrubbed || "模型调用失败（没有给出原因）";
}
