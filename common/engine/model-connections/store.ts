import { chmod, copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "../agent/atomic-write.js";
import { withFileLock } from "../fs-lock.js";
import type {
  ConnectionToolEndpoint, ConnectionToolKind, ConnectionTools, ConnectionTtsEndpoint,
  ModelConnection, PublicConnectionTools, PublicModelConnection, PublicToolEndpoint,
} from "./types.js";
// 类型走平台层的 barrel：`common/` 只允许 import `platforms/index.js`（见 platform-boundary 测试）。
import type { SecretProtector } from "../../../platforms/index.js";
import { NotFoundError } from "../errors.js";

/**
 * 内置的模型提供商：**Base URL 已经填好**，用户只需要粘一个 API Key 就能用（第一条产品判据）。
 *
 * 排序是**有意的**：DeepSeek 排第一（国内直连、OpenAI 兼容、价格低，是默认落点），后面是国内可直连的
 * GLM、小米 MiMo、Kimi、千问，**两家国外的（OpenAI、Anthropic）排在最末两位**（2026-11-12 用户要求）；
 * 顺序由 `read()` 里的 `rank` 强制，不随用户的编辑历史漂移。
 *
 * 只内置「注册即用、Base URL 固定」的提供商：OpenAI / Anthropic 曾于 2026-10-16 下线，2026-11-12 按要求
 * 加回并固定排在最后两位。端点均取自官方文档：
 * - DeepSeek https://api.deepseek.com、GLM https://open.bigmodel.cn/api/paas/v4（OpenAI 兼容）；
 * - 小米 MiMo https://token-plan-cn.xiaomimimo.com/v1（OpenAI 兼容）；
 * - Kimi https://api.moonshot.cn/v1（OpenAI 兼容，platform.moonshot.cn/docs/intro）；
 * - 千问 https://dashscope.aliyuncs.com/compatible-mode/v1（OpenAI 兼容，百炼「兼容 OpenAI」文档；
 *   百炼另给按业务空间区分的专属域名 `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`，
 *   那条无法预填，用户自己改；
 * - OpenAI https://api.openai.com/v1（OpenAI 兼容）、Anthropic https://api.anthropic.com
 *   （Anthropic 协议，走 anthropicBaseUrl）。
 *
 * 官网（`websiteUrl`）= **取 Key / 充值**的实际页面，不是 API 端点；2026-11-12 逐个核对过（HTTP 200 或官方文档/官网 JS 里列出的路由）：
 * - DeepSeek https://platform.deepseek.com/api_keys（api-docs.deepseek.com 首页链接的 Key 页面，实测 200）；
 * - GLM https://open.bigmodel.cn/usercenter/apikeys（实测 200）；
 * - 小米 MiMo https://platform.xiaomimimo.com/console/api-keys（官网 JS 里控制台侧栏的 apiKeys 路由，实测 200）；
 * - Kimi https://platform.kimi.com/console/api-keys（platform.moonshot.cn/console/api-keys 已 302 到这里，实测 200）；
 * - 千问 https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key（百炼帮助文档《获取 API Key》给的地址，实测 200）；
 * - OpenAI https://platform.openai.com/api-keys（OpenAI 官方 SDK README 指向 platform.openai.com；**待确认**：本机直连返回 403
 *   Cloudflare 挑战页，无法在这台机器上确认页内内容；如失效改填 https://platform.openai.com/settings/organization/api-keys）；
 * - Anthropic https://platform.claude.com/settings/keys（console.anthropic.com/settings/keys 已 301 到这里；**待确认**：
 *   本机访问被区域限制页拦下，只能确认 301 目标，页面本身未看到）。
 *
 * 三条约束：
 * 1. `baseUrl` / `anthropicBaseUrl` 必须**一直有值**（哪怕用户从来不编辑），否则编辑表单要求手填 URL，
 *    「只需要填 Key」当场失效；
 * 2. 只加、不改、不删已有 id —— `read()` 靠 id 合并，改 id 等于给老用户凭空多出一条空条目。
 *   Anthropic 走 Anthropic 协议（`anthropicBaseUrl`），其余走 OpenAI 兼容协议（`baseUrl`）；
 * 3. 真要**下线**一条，不能只从这里删掉：任何一次保存都会把当时可见的预设一起落盘（`upsert` 把
 *    `read()` 的全部条目写回文件），所以老用户的文件里已经有那一行了 —— 还得进 `RETIRED_CONNECTIONS`。
 */
const DEFAULT_CONNECTIONS: ModelConnection[] = [
  {
    id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", websiteUrl: "https://platform.deepseek.com/api_keys", apiKey: "", createdAt: "", updatedAt: "",
    // 2026-11-14 DeepSeek 官方文档（api-docs.deepseek.com）新开的三个工具端点，与对话**同一个 API Key**：
    // 搜索 `POST /v1/tools/search`、语音合成 `POST /v1/tools/tts`、语音识别 `POST /v1/tools/asr`。
    // 只预填地址，不填 Key（留空即复用主 Key）；官方另有 `/v1/tools/fetch`、`/v1/tools/ocr`，本次不做。
    tools: {
      search: { baseUrl: "https://api.deepseek.com/v1/tools/search" },
      tts: { baseUrl: "https://api.deepseek.com/v1/tools/tts" },
      asr: { baseUrl: "https://api.deepseek.com/v1/tools/asr" },
    },
  },
  { id: "glm", name: "GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", websiteUrl: "https://open.bigmodel.cn/usercenter/apikeys", apiKey: "", createdAt: "", updatedAt: "" },
  { id: "xiaomi", name: "Xiaomi MiMo", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1", websiteUrl: "https://platform.xiaomimimo.com/console/api-keys", apiKey: "", createdAt: "", updatedAt: "" },
  { id: "kimi", name: "Kimi（月之暗面）", baseUrl: "https://api.moonshot.cn/v1", websiteUrl: "https://platform.kimi.com/console/api-keys", apiKey: "", createdAt: "", updatedAt: "" },
  { id: "qwen", name: "千问（阿里云百炼）", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", websiteUrl: "https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key", apiKey: "", createdAt: "", updatedAt: "" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", websiteUrl: "https://platform.openai.com/api-keys", apiKey: "", createdAt: "", updatedAt: "" },
  { id: "anthropic", name: "Anthropic", baseUrl: "", anthropicBaseUrl: "https://api.anthropic.com", websiteUrl: "https://platform.claude.com/settings/keys", apiKey: "", createdAt: "", updatedAt: "" },
];

/**
 * 已下线的内置提供商（OpenCode Zen、OpenRouter、MiniMax）：曾经在列表里，现在不做内置推荐了。
 *
 * **不要再往这里加 openai / anthropic**：这两家 2026-10-16 下线过、2026-11-12 按要求重新内置
 * （固定排在最后两位）。留在这里会被 `read()` 滤掉，老用户列表里就永远看不到它们。
 *
 * 只在 `DEFAULT_CONNECTIONS` 里删掉是不够的：老安装的文件里早就有这几行（见上面第 3 条），
 * 于是它们会永远留在那些用户的列表里。所以读的时候一并滤掉 —— 同时也就意味着下次落盘时
 * 这几行连同它们的 Key 一起从文件里消失（这是「去掉」的本意，不是顺手删数据）。
 */
const RETIRED_CONNECTIONS = new Set(["opencode", "openrouter", "minimax"]);

/**
 * 三项工具端点的固定顺序：读、写、展示都用这一份，免得三处各排一遍、各说一套。
 *
 * 其余六家（GLM / 小米 / Kimi / 千问 / OpenAI / Anthropic）**不预填工具端点**：本次没有查证它们是否
 * 开放同类接口，凭印象写默认值就是给用户一个必然 404 的地址。空着由用户自己填。
 */
const TOOL_KINDS: readonly ConnectionToolKind[] = ["search", "tts", "asr"];

/** 一个工具端点里所有文本字段的读法：非字符串与纯空白一律当没填。 */
function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 一个工具端点（搜索 / ASR）：**地址是「配没配」的唯一判据**。
 *
 * 地址为空 = 用户把这一项清空了。这里刻意返回 `{ baseUrl: "" }` 而不是 `undefined`：只有留下这个
 * 「墓碑」，`read()` 补预置端点时才分得清「从没配过」与「用户主动删了」，不会删了又自己长回来
 * （与 `websiteUrl` 存空串是同一条规矩）。不填 Key 时不写 `apiKey` 字段——缺省不该凭空多出字段。
 */
function normalizeToolEndpoint(value: unknown): ConnectionToolEndpoint {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const baseUrl = readText(raw.baseUrl).replace(/\/$/, "");
  if (!baseUrl) return { baseUrl: "" };
  const apiKey = readText(raw.apiKey);
  const model = readText(raw.model);
  return { baseUrl, ...(apiKey ? { apiKey } : {}), ...(model ? { model } : {}) };
}

/** TTS 多两项：音色与音频格式（其余同 {@link normalizeToolEndpoint}）。 */
function normalizeTtsEndpoint(value: unknown): ConnectionTtsEndpoint {
  const base = normalizeToolEndpoint(value);
  if (!base.baseUrl) return base;
  const raw = value as Record<string, unknown>;
  const voiceId = readText(raw.voiceId);
  const format = readText(raw.format);
  return { ...base, ...(voiceId ? { voiceId } : {}), ...(format ? { format } : {}) };
}

/**
 * 工具端点整体：**只收「提了的」那几项**，没提的 kind 不出现在结果里 —— 调用方据此区分
 * 「没提（沿用原值）」与「显式清空（地址为空）」两种语义。
 */
function normalizeTools(value: unknown): ConnectionTools | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const tools: ConnectionTools = {};
  if ("search" in raw) tools.search = normalizeToolEndpoint(raw.search);
  if ("tts" in raw) tools.tts = normalizeTtsEndpoint(raw.tts);
  if ("asr" in raw) tools.asr = normalizeToolEndpoint(raw.asr);
  return Object.keys(tools).length ? tools : undefined;
}

/** 落盘合并：没提的 kind 沿用原值，提了的（含显式清空）以载荷为准。 */
function mergeTools(existing: ConnectionTools | undefined, input: unknown): ConnectionTools | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return existing;
  const mentioned = normalizeTools(input);
  if (!mentioned) return existing;
  const merged: ConnectionTools = { ...existing, ...mentioned };
  for (const kind of TOOL_KINDS) {
    const next = merged[kind];
    // 地址还在、子 Key 空 = **沿用原值**（与主 Key 的 `input.apiKey || existing?.apiKey` 同一条约定）：
    // 界面只改地址时载荷里没有 Key，不能因此把用户为这项单独买的 Key 抹掉。
    // 地址传空 = 整项清掉（上面合并时已经只留了 `baseUrl: ""` 的墓碑）。
    if (next && next.baseUrl && !next.apiKey && existing?.[kind]?.apiKey) merged[kind] = { ...next, apiKey: existing[kind]!.apiKey };
  }
  return Object.keys(merged).length ? merged : undefined;
}

/** 对外形状里的一个端点：**没有 Key**，只有「这一项填没填自己的 Key」。 */
function publicEndpoint(endpoint: ConnectionToolEndpoint): PublicToolEndpoint {
  const { apiKey, ...rest } = endpoint;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}

/**
 * 把落盘行里的工具子 Key 一并封存：返回**改过的 `tools`**（没变就返回 `undefined`）。
 *
 * 只封主 Key、不封子 Key，等于让用户为搜索单独买的 Key 明文躺在盘上——同一个文件里两种保护，
 * 用户不可能猜到哪一行没封。所以两者用同一套。
 */
function sealToolKeys(raw: unknown, protector: SecretProtector, seal: (plain: string) => string): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...source };
  for (const kind of TOOL_KINDS) {
    const endpoint = source[kind];
    if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) continue;
    const fields = endpoint as Record<string, unknown>;
    const key = typeof fields.apiKey === "string" ? fields.apiKey : "";
    if (!key || protector.isSealed(key)) continue;
    changed = true;
    next[kind] = { ...fields, apiKey: seal(key) };
  }
  return changed ? next : undefined;
}

/** 对外形状里的工具端点：清空过的（地址为空）当作没配，界面不该看见墓碑。 */
function publicTools(tools: ConnectionTools | undefined): PublicConnectionTools | undefined {
  if (!tools) return undefined;
  const view: PublicConnectionTools = {};
  if (tools.search?.baseUrl) view.search = publicEndpoint(tools.search);
  if (tools.tts?.baseUrl) {
    const { voiceId, format } = tools.tts;
    view.tts = { ...publicEndpoint(tools.tts), ...(voiceId ? { voiceId } : {}), ...(format ? { format } : {}) };
  }
  if (tools.asr?.baseUrl) view.asr = publicEndpoint(tools.asr);
  return Object.keys(view).length ? view : undefined;
}

/** Keeps only model ids mapped to a non-empty list of modality names; anything else is "unknown". */
function normalizeInputByModel(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const declared: Record<string, string[]> = {};
  for (const [modelId, modalities] of Object.entries(value as Record<string, unknown>)) {
    if (!modelId.trim() || !Array.isArray(modalities)) continue;
    const list = modalities.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (list.length) declared[modelId] = list;
  }
  return Object.keys(declared).length ? declared : undefined;
}

/**
 * 对外（浏览器）看到的形状：去掉 Key，并把「用户清空的官网」（落盘是空串）表现成**缺席**。
 *
 * 为什么要分两种：落盘必须能区分「从没填过」与「用户主动删了」，否则读的时候又会把预置官网补回来，
 * 变成「删了又自己长回来」；但对界面来说，“没有链接”只有一种形态，不该让它去判空串。
 */
function publicView(connection: ModelConnection): PublicModelConnection {
  const { apiKey, websiteUrl, tools, ...rest } = connection;
  const viewTools = publicTools(tools);
  return { ...rest, ...(websiteUrl ? { websiteUrl } : {}), ...(viewTools ? { tools: viewTools } : {}), hasApiKey: Boolean(apiKey) };
}

/** Keeps model ids the user typed: trimmed, non-empty, de-duplicated, in the order given. */
function normalizeModels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = [...new Set(value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean))];
  return ids.length ? ids : undefined;
}

/**
 * 官网地址：只收 http(s)。
 *
 * 它会被渲染成一个可点击的链接，所以别的协议（`javascript:`、`file:`）一律当没填 —— 这不是格式洁癖，
 * 是别让一个手填/手改的配置变成页面里的可执行链接。
 *
 * 三种结果分得很清（混在一起就是“清空之后又自己长回来”这类 bug）：
 * - 不是字符串 = **没提**（`undefined`，调用方沿用原值）；
 * - 空串 = **用户主动清空**（返回 `""`，落盘也存空串，见 `read()` 里补预置官网那段）；
 * - 其他非法值（`javascript:` 等）= 当清空处理，不当地址用。
 */
function normalizeWebsiteUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const url = value.trim();
  if (!url) return "";
  return /^https?:\/\/\S+$/i.test(url) ? url : "";
}

/**
 * 默认保护器：什么都不做。**生产路径只有一处**构造这个 store（`server/platform.ts`）且必须传入平台的
 * 保护器；这个默认值只是让测试不必构造一个平台层。忘了传不会崩，但会退化成"不封存 + 0600"，
 * 所以别在别处 new 它。
 */
const NO_PROTECTION: SecretProtector = { isSealed: () => false, seal: () => undefined, open: () => undefined };

export class ModelConnectionStore {
  private readonly file: string;
  /**
   * 解封缓存：读路径每个会话每次发消息都会走一遍（runtime context 要 Key），不能每次都起一个
   * PowerShell。键是落盘的封存值，值是明文。
   */
  private readonly openedKeys = new Map<string, string>();
  /**
   * 解不开的封存值：id → **落盘原文**。
   *
   * 换机器 / 换用户之后 DPAPI 解不开（也可能只是 PowerShell 抽了一下）。这种值**绝不能**当成"没有 Key"
   * 再写回去——那会把用户唯一的凭据永久抹掉。所以：读的时候对外报空（诚实——现在确实用不了），
   * 写的时候把原文原样放回（可恢复——回到原来那台机器/那个用户就还能用）。
   */
  private readonly unopened = new Map<string, string>();
  constructor(root: string, private readonly protector: SecretProtector = NO_PROTECTION) { this.file = path.join(root, "model-connections.json"); }

  /**
   * 把历史明文一次性改成封存。返回是否真的写回了。
   *
   * 只在启动时调一次：老用户的 Key 已经在盘上躺成明文，不主动改的话这个缺陷会一直留着。
   * **只碰明文**：已封存的值原样保留——不走"先解密再加密"那条路，那条路上任何一次解不开都会变成数据丢失。
   */
  async sealStoredKeys(): Promise<boolean> {
    return withFileLock(this.file, async () => {
      const rows = await this.readRows();
      let changed = false;
      const sealed = rows.map((row) => {
        const key = typeof row.apiKey === "string" ? row.apiKey : "";
        // 工具子 Key 与主 Key 是同一种凭据，不能只封主 Key 而把它们留在明文里（那就是半个封存）。
        const mainNeedsSeal = Boolean(key) && !this.protector.isSealed(key);
        const tools = sealToolKeys(row.tools, this.protector, (plain) => this.sealKey(plain));
        if (!mainNeedsSeal && tools === undefined) return row;
        changed = true;
        return { ...row, ...(mainNeedsSeal ? { apiKey: this.sealKey(key) } : {}), ...(tools !== undefined ? { tools } : {}) };
      });
      if (!changed) return false;
      await this.writeRows(sealed);
      return true;
    });
  }

  /**
   * 落盘的行，**原样**（不解封）。
   *
   * 读不出来**不等于**「一条都没配」：以前这里 `catch { return [] }` 把半截 JSON、EACCES、EIO
   * 一起吞成空列表，接着任何一次保存都会把用户自建的提供商连同已封存的 Key 整份覆盖掉
   * （2026-11-07 20:05 评审实测：截断文件 → list() 只剩三条内置项 → 再存一条，原连接与 Key 永久消失）。
   * 现在：文件不存在 = 真没有；读不了 = 抛错（不装作空）；解析不了 = 先把原文备份成 `.corrupt-<时间戳>`
   * 再大声报，这样即使随后有人写回，凭据也还躺在备份里可以捞。
   */
  private async readRows(): Promise<Array<Record<string, unknown>>> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error(`模型连接文件读不了（${this.file}）：${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object") : [];
    } catch {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      await copyFile(this.file, backup).catch(() => undefined);
      console.warn(`[warn] 模型连接文件不是合法 JSON，已备份到 ${path.basename(backup)}，本次按空处理（原来的提供商与 Key 在备份里）`);
      return [];
    }
  }

  /** 解封：明文原样返回；已封存的解一次并缓存；解不开就报空，并记下原文以便写回。 */
  private openKey(id: string, stored: string): string {
    if (!stored) return "";
    if (!this.protector.isSealed(stored)) return stored;
    const cached = this.openedKeys.get(stored);
    if (cached !== undefined) return cached;
    const plain = this.protector.open(stored);
    if (plain === undefined) {
      console.warn(`[warn] 连接「${id}」的 API Key 解不开（换了机器或换了用户？）——暂时按未配置处理，原文仍留在文件里`);
      this.unopened.set(id, stored);
      this.openedKeys.set(stored, "");
      return "";
    }
    this.openedKeys.set(stored, plain);
    return plain;
  }

  /** 要落盘的 Key：明文就封存；没有保护器时原样返回（由文件权限 0600 兜底）。 */
  private sealKey(plain: string): string {
    if (!plain || this.protector.isSealed(plain)) return plain;
    return this.protector.seal(plain) ?? plain;
  }

  async list(): Promise<PublicModelConnection[]> {
    return (await this.read()).map(publicView);
  }
  async listForRuntime(): Promise<ModelConnection[]> { return this.read(); }
  async upsert(input: Omit<ModelConnection, "id" | "createdAt" | "updatedAt"> & { id?: string }): Promise<PublicModelConnection> {
    // 整份读改写必须串行：两个窗口同时保存两条提供商时，后写者会把先写者整行（含 Key）覆盖掉，
    // 而两边都拿到「保存成功」（2026-11-07 20:05 评审实测 8 并发只剩 1 条）。用 job / schedule / channel 同一把锁。
    return withFileLock(this.file, () => this.upsertLocked(input));
  }

  private async upsertLocked(input: Omit<ModelConnection, "id" | "createdAt" | "updatedAt"> & { id?: string }): Promise<PublicModelConnection> {
    const now = new Date().toISOString();
    const items = await this.read();
    const existing = input.id ? items.find((item) => item.id === input.id) : undefined;
    // 缺省 ≠ 清空：界面保存载荷里没有 `inputByModel`（只改名字/Key 时也一样），以前这种「没提」
    // 会被当成「删掉」，把用户手工纠正过的模态声明无声抹平。显式传 `{}` 才是清空。
    const declaredInput = input.inputByModel === undefined ? existing?.inputByModel : normalizeInputByModel(input.inputByModel);
    const declaredModels = normalizeModels(input.models);
    // 官网地址：**没提**就沿用原值（界面只改名字/Key 时载荷里没有它，不能因此把内置的官网抹掉）；
    // 显式传空串 = 用户自己把输入框删干净了 → 存空串，链接消失（不再回退成预置值）。
    const websiteUrl = input.websiteUrl === undefined ? existing?.websiteUrl : normalizeWebsiteUrl(input.websiteUrl);
    // 工具端点同一条规矩：**没提**（界面只改名字/Key 时载荷里没有 `tools`）沿用原值，
    // 提了的 kind 以载荷为准（地址传空串 = 清掉这一项，见 `normalizeToolEndpoint`）。
    const tools = mergeTools(existing?.tools, input.tools);
    const next: ModelConnection = {
      id: existing?.id ?? input.id ?? randomUUID(),
      name: input.name.trim(),
      baseUrl: input.baseUrl.trim().replace(/\/$/, ""),
      ...(input.anthropicBaseUrl?.trim() ? { anthropicBaseUrl: input.anthropicBaseUrl.trim().replace(/\/$/, "") } : {}),
      ...(websiteUrl !== undefined ? { websiteUrl } : {}),
      apiKey: input.apiKey || existing?.apiKey || "",
      ...(declaredInput ? { inputByModel: declaredInput } : {}),
      ...(declaredModels ? { models: declaredModels } : {}),
      ...(tools && Object.keys(tools).length ? { tools } : {}),
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    };
    if (!next.name || (!next.baseUrl && !next.anthropicBaseUrl)) throw new Error("Model connection requires a name and at least one Base URL");
    const rest = items.filter((item) => item.id !== next.id);
    await this.write([next, ...rest]);
    return publicView(next);
  }
  async remove(id: string): Promise<void> {
    await withFileLock(this.file, async () => {
      if (DEFAULT_CONNECTIONS.some((preset) => preset.id === id)) this.removedDefaults.add(id);
      await this.write((await this.read()).filter((item) => item.id !== id));
    });
  }
  async resolve(id: string): Promise<ModelConnection> {
    const item = (await this.read()).find((connection) => connection.id === id);
    if (!item) throw new NotFoundError(`Model connection not found: ${id}`);
    return item;
  }
  /** Default ids the user removed from this store instance; persisted as tombstones on write. */
  private readonly removedDefaults = new Set<string>();

  private async read(): Promise<ModelConnection[]> {
    const items: ModelConnection[] = [];
    for (const value of await this.readRows()) {
      if (value.removed === true && typeof value.id === "string") { this.removedDefaults.add(value.id); continue; }
      const [normalized] = this.normalize(value);
      if (normalized) items.push(normalized);
    }
    // Always expose the seeded default providers alongside persisted ones; the
    // persisted entry wins for the same id, and defaults the user removed stay hidden.
    const seen = new Set(items.map((item) => item.id));
    for (const preset of DEFAULT_CONNECTIONS) {
      if (!seen.has(preset.id) && !this.removedDefaults.has(preset.id)) { items.push(preset); seen.add(preset.id); }
    }
    // 官网地址是 2026-11-12 才有的字段：老用户的文件里那条 DeepSeek 是当年落盘的，没有 `websiteUrl`。
    // 不补的话「官方地址已填好」只对新装成立 —— 升级上来的用户恰恰是大多数。`""` 是用户主动清空，不补。
    const presetWebsite = new Map(DEFAULT_CONNECTIONS.map((preset) => [preset.id, preset.websiteUrl]));
    const withWebsite = items.map((item) => (item.websiteUrl === undefined && presetWebsite.get(item.id)
      ? { ...item, websiteUrl: presetWebsite.get(item.id) }
      : item));
    // 工具端点是 2026-11-14 才有的字段，同一条理由：老用户文件里那条 DeepSeek 是当年落盘的。
    // 只补**完全没有 `tools`** 的情况（= 那时候还没这个字段）；有一项被用户清空时
    // `tools` 里留的是 `baseUrl: ""` 墓碑，不会被当成「从没配过」补回来。
    const presetTools = new Map(DEFAULT_CONNECTIONS.filter((preset) => preset.tools).map((preset) => [preset.id, preset.tools!]));
    const withTools = withWebsite.map((item) => (item.tools === undefined && presetTools.get(item.id)
      ? { ...item, tools: presetTools.get(item.id) }
      : item));
    // 顺序由这里定，不由编辑历史定：内置提供商按 `DEFAULT_CONNECTIONS` 排在最前（DeepSeek 第一），
    // 用户自己加的一律排在后面。`upsert` 会把刚保存的那条插到最前，不重排的话「第一个是谁」
    // 会随着用户点过哪条而变（他刚编辑过 Anthropic，Anthropic 就跑到第一去了）。
    const rank = new Map(DEFAULT_CONNECTIONS.map((preset, index) => [preset.id, index]));
    return withTools
      .filter((item) => !RETIRED_CONNECTIONS.has(item.id))
      .sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))
      // 工具子 Key 与主 Key 一样只在 runtime 侧解封（`list()` 拿到的 public 形状里根本没有它们）。
      .map((item) => ({ ...item, apiKey: this.openKey(item.id, item.apiKey), ...(item.tools ? { tools: this.openTools(item) } : {}) }));
  }

  /** 解封一条连接里所有工具子 Key；没配子 Key 的那项原样返回（留空 = 复用主 Key）。 */
  private openTools(connection: ModelConnection): ConnectionTools {
    const tools: ConnectionTools = {};
    for (const kind of TOOL_KINDS) {
      const endpoint = connection.tools?.[kind];
      if (!endpoint) continue;
      tools[kind] = { ...endpoint, ...(endpoint.apiKey ? { apiKey: this.openKey(`${connection.id}:${kind}`, endpoint.apiKey) } : {}) };
    }
    return tools;
  }

  private normalize(value: Record<string, unknown>): ModelConnection[] {
    if (typeof value.id !== "string" || typeof value.name !== "string" || typeof value.baseUrl !== "string") return [];
    const now = new Date().toISOString();
    const declaredInput = normalizeInputByModel(value.inputByModel);
    const declaredModels = normalizeModels(value.models);
    // 存盘的是“地址”或“用户主动清空的空串”，两种都要留着（见 `read()` 里补预置官网那段）。
    const storedWebsite = typeof value.websiteUrl === "string" ? normalizeWebsiteUrl(value.websiteUrl) : undefined;
    // 工具端点：老文件里根本没有这个字段 → `undefined`，读出来也不会凭空多一个 `tools`。
    const storedTools = normalizeTools(value.tools);
    return [{
      id: value.id,
      name: value.name,
      baseUrl: value.baseUrl,
      ...(typeof value.anthropicBaseUrl === "string" && value.anthropicBaseUrl.trim() ? { anthropicBaseUrl: value.anthropicBaseUrl } : {}),
      ...(storedWebsite !== undefined ? { websiteUrl: storedWebsite } : {}),
      apiKey: typeof value.apiKey === "string" ? value.apiKey : "",
      ...(declaredInput ? { inputByModel: declaredInput } : {}),
      ...(declaredModels ? { models: declaredModels } : {}),
      ...(storedTools ? { tools: storedTools } : {}),
      createdAt: typeof value.createdAt === "string" ? value.createdAt : now,
      updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : now,
    }];
  }
  private async write(items: ModelConnection[]): Promise<void> {
    const rows: Array<Record<string, unknown>> = items.map((item) => ({ ...item }));
    const live = new Set(items.map((item) => item.id));
    for (const id of [...this.removedDefaults]) {
      if (live.has(id)) { this.removedDefaults.delete(id); continue; }
      rows.push({ id, removed: true });
    }
    await this.writeRows(rows.map((row) => {
      if (typeof row.id !== "string" || !("apiKey" in row)) return row; // tombstone 行
      const id = row.id;
      const tools = this.sealRowTools(id, row.tools);
      const withTools = tools === undefined ? {} : { tools };
      const key = typeof row.apiKey === "string" ? row.apiKey : "";
      // 这个连接的 Key 是空的、且我们记着一份"解不开的原文"：原文放回，别把用户唯一的凭据写空。
      if (!key && this.unopened.has(id)) return { ...row, ...withTools, apiKey: this.unopened.get(id) };
      this.unopened.delete(id); // 设了新 Key，旧密文不再保留
      return { ...row, ...withTools, apiKey: this.sealKey(key) };
    }));
  }

  /**
   * 落盘前把工具子 Key 一起封存；没有子 Key（或已封）时返回 `undefined`，调用方就不动 `tools`。
   *
   * 解不开的子 Key 与主 Key 同一条规矩：**原文原样放回**（见字段 `unopened`）。只护主 Key 不护子 Key
   * 等于“换台机器之后，一保存就把那一项的凭据抹了”——同一个文件里两种命运，用户不可能猜到。
   */
  private sealRowTools(id: string, raw: unknown): Record<string, unknown> | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const source = raw as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = { ...source };
    for (const kind of TOOL_KINDS) {
      const endpoint = source[kind];
      if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) continue;
      const fields = endpoint as Record<string, unknown>;
      const key = typeof fields.apiKey === "string" ? fields.apiKey : "";
      const unopenedKey = `${id}:${kind}`;
      if (!key) {
        // 读侧解不开时报空，写回时得把原文放回去——否则这次保存就把用户那一项子 Key 永久抹了。
        if (this.unopened.has(unopenedKey)) { changed = true; next[kind] = { ...fields, apiKey: this.unopened.get(unopenedKey) }; }
        continue;
      }
      this.unopened.delete(unopenedKey);
      if (this.protector.isSealed(key)) continue;
      changed = true;
      next[kind] = { ...fields, apiKey: this.sealKey(key) };
    }
    return changed ? next : undefined;
  }

  /** 落盘：JSON + 0600。原子写——裸 `writeFile` 有「文件瞬间是 0 字节」的窗口，读侧正好撞进去就等于全部连接消失。 */
  private async writeRows(rows: Array<Record<string, unknown>>): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, `${JSON.stringify(rows, null, 2)}\n`);
    // 没有保护器的平台（POSIX 现状）就靠这一步兜底：只有本人能读。
    await chmod(this.file, 0o600).catch(() => undefined);
  }
}
