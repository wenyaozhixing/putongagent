/**
 * 界面上的失败提示：**说人话 + 给下一步**，原文收起。
 *
 * 引擎侧已经有一层 `engine/runtime/model-error-text.ts`，但它吐的是给日志/CLI 看的中文单句，而界面
 * 还要两条别的东西：一条**分类标题**（「模型密钥未配置」比「执行失败」有用得多）和一个**下一步动作**
 * （去设置里哪一页）。而界面又要双语，引擎那层只能写死一种语言，所以分类留在界面这一层做。
 *
 * 边界：
 * - **已经有中文的报错原样透传**。服务端有一批手写中文提示（「密码不正确」「这条连接只配了…」），
 *   它们是成品文案，再包一层只会变差。
 * - 只有**英文/技术原文**才分类改写；认不出来的归到 `internal`（「操作没有完成」），原文进 `detail`。
 *   不编原因、不改写未知报错——这是和引擎那层同一条规矩。
 * - `detail` 是给排障用的：去掉本机路径与「照做这些命令」的行（`See: C:\…\docs\providers.md`、
 *   `Use /login …`），那些只会把用户引到自己的安装目录上。
 */
import { currentLocale, translate, type MsgKey } from "./i18n";

export type ErrorKind =
  | "auth"
  | "authInvalid"
  | "model"
  | "context"
  | "quota"
  | "rate"
  | "image"
  | "imageCount"
  | "upstream"
  | "network"
  | "runtime"
  | "permission"
  | "stalled"
  | "busy"
  | "internal";

interface Rule {
  kind: Exclude<ErrorKind, "internal">;
  match: RegExp;
}

/**
 * 英文报错的分类表。顺序有意义：先认「能自己修好的」（密钥、模型名），再认上游的临时故障。
 * 与引擎侧的规则**故意重复**（那边是 zh 单句、给非界面的调用方），两处改一处不算完——都有测试盯着。
 */
const RULES: Rule[] = [
  { kind: "auth", match: /no api key|api[ _-]?key (?:is )?not (?:set|found|configured|provided)|missing (?:api[ _-]?key|credentials?)/i },
  { kind: "authInvalid", match: /invalid api key|incorrect api key|unauthorized|\b40[13]\b|invalid[^.]{0,20}(?:token|credential)|authentication/i },
  { kind: "model", match: /model[^.]{0,40}(?:does not exist|not found|not available)|invalid model|no such model|do not have access to (?:the )?model/i },
  { kind: "context", match: /context (?:window|length)|too many tokens|maximum context|prompt is too long|token limit/i },
  { kind: "quota", match: /insufficient (?:quota|balance|credit)|exceeded your current quota|\bbilling\b|payment required|\b402\b/i },
  { kind: "rate", match: /\b429\b|rate limit|too many requests|overloaded|server is busy/i },
  // 图片格式：端点只收 png/jpeg/webp 的 `data:` URL。这一类**用户自己能修**（另存成 png/jpg），
  // 所以必须单独一类，不能落进 internal——用户截到的那句“平台没能识别出具体原因”就是这么来的。
  { kind: "image", match: /only https image urls|image_url part in a message/i },
  // 图片来源没问题但**数量**超了：端点按「本轮新增几张」硬卡（「takes at most 8 new images per turn」）。
  // 平台侧 `tool-image-guard.ts` 会先削到上限，这里兜的是用户自己贴了更多张、或端点上限比平台默认更小。
  { kind: "imageCount", match: /takes at most \d+ (?:new )?images|too many images|adds \d+ images/i },
  { kind: "upstream", match: /timed out waiting for response headers|headers timeout|UND_ERR|body timeout|terminated|stream (?:closed|ended) prematurely|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE/i },
  { kind: "network", match: /fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|network|proxy/i },
  { kind: "runtime", match: /spawn[^.]*ENOENT|command not found|is not installed|not installed|runtime[^.]{0,30}(?:unavailable|not available|failed to start)/i },
  { kind: "permission", match: /EACCES|EPERM|EROFS|permission denied|read-only file system/i },
  { kind: "stalled", match: /no progress for \d+|no output for \d+|stalled|timed out after \d+/i },
  // 会话上一轮没停下（pi 的守卫：`Agent is already processing…`）。用户自己能解：再发一次。
  // 归到 internal 的话，界面上就是「平台没能识别出具体原因」——那就是用户报的那句（2026-11-16）。
  { kind: "busy", match: /already processing|isStreaming|session is busy|streamingBehavior/i },
];

const CJK = /[\u4e00-\u9fff]/;

/** 技术噪声：SDK/CLI 在报错后面追加的「照做这些命令」。整行丢掉。 */
const ADVICE_LINE = /^\s*(?:see\b|use\s|run\b|please\b|install\b|docs?\b|read\b)/i;
const LOCAL_PATH = /(?:\b[A-Za-z]:\\[^\s"',;]+|\/(?:home|Users|opt|usr|var|tmp)\/[^\s"',;]+)/g;
/** 非全局版本：`test()` 带 `g` 会记住 `lastIndex`，连续判定会漏。 */
const HAS_LOCAL_PATH = /(?:\b[A-Za-z]:\\|\/(?:home|Users|opt|usr|var|tmp)\/)/;

/** 去掉本机路径与建议行，压成一句；够长就截断。只做减法，不改写。 */
export function scrubTechnicalText(raw: string): string {
  const kept = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !ADVICE_LINE.test(line) && !/\.md\b/.test(line) && !HAS_LOCAL_PATH.test(line));
  const joined = kept.join(" ").replace(LOCAL_PATH, "").replace(/\s+/g, " ").trim();
  return joined.length > 300 ? `${joined.slice(0, 300)}…` : joined;
}

/** 一条失败提示的三部分：分类标题、正文（人话 + 下一步）、可折叠的原文。 */
export interface ErrorDescription {
  /** 分类标题的 key；`null` = 原文本就是成品文案，界面照原样显示。 */
  title: MsgKey | null;
  body: string;
  /** 去掉路径与命令建议之后的原文；无可补充时为 undefined。 */
  detail?: string;
}

function titleKey(kind: ErrorKind): MsgKey {
  return `error.${kind}.title`;
}

function bodyKey(kind: ErrorKind): MsgKey {
  return `error.${kind}.body`;
}

function classify(raw: string): ErrorKind {
  return RULES.find((rule) => rule.match.test(raw))?.kind ?? "internal";
}

/**
 * 把一条失败原文翻译成界面语言：分类标题 + 人话正文 + 技术详情。
 *
 * 已经含中文的原文视为成品文案（服务端手写提示、引擎那层的输出），原样返回。
 */
export function describeError(raw: string | undefined | null): ErrorDescription {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { title: titleKey("internal"), body: translate(currentLocale(), bodyKey("internal")) };
  // 先洗再判：服务端的中文提示里常带本机路径（安装目录、会话文件），那些字不能让整句被当成「人话」。
  const scrubbed = scrubTechnicalText(text);
  if (!scrubbed) return { title: titleKey("internal"), body: translate(currentLocale(), bodyKey("internal")) };
  if (CJK.test(scrubbed)) return { title: null, body: scrubbed };
  const kind = classify(scrubbed);
  const body = translate(currentLocale(), bodyKey(kind));
  return { title: titleKey(kind), body, detail: scrubbed !== body ? scrubbed : undefined };
}

/**
 * 只要一句可放进现有错误条的文字（`ErrorBanner`、`.modal-error`、`ApiError.message` 这些地方）。
 *
 * 原文用空行接在正文后面：这些位置没有折叠控件，直接丢掉原文等于排障线索全没。
 */
export function productErrorMessage(raw: string | undefined | null): string {
  const described = describeError(raw);
  return described.detail ? `${described.body}\n\n${described.detail}` : described.body;
}
