import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../agent/atomic-write.js";
import type { TraceReasoningMode } from "../session/trace.js";
import { reasoningModeFrom } from "../session/trace.js";
import type { GenePlacement } from "../session/injection.js";

/**
 * 全平台设置（`runtime/settings.json`）—— 目前只有**记忆上限**这一组。
 *
 * 为什么不是 `runtime/defaults.json`：那份文件的语义是"默认运行时/模型"，`applyPlatformDefaults`
 * 会把它套到共享的 `RuntimeProfile` 上；把记忆上限塞进去，下一个读它的人会以为 profile 里也有。
 * 仓库的惯例是**一个设置域一份文件**（`defaults.json` / `network.json` / `appearance.json` /
 * `runtime-commands.json`），这里照办。
 *
 * 读用同步（与 `defaults/store.ts` 同一口径）：文件只有几十字节，而注入路径是每个回合的**同步**
 * 起点之一，为它把整条链路改成异步不值得。坏文件不抛 —— 读不动的设置文件不该让平台起不来，
 * 也不该让某个智能体每轮都注入失败。
 *
 * ⚠️ 这份文件**不在 `self-upgrade` 的覆盖范围**（那五类是 agent.md / gene.md / skills /
 * knowledge / workflows），所以**改键名只能靠启动期 repair**，不能靠模板升级。加键时想清楚。
 */
export interface GlobalSettings {
  memory?: { hot?: number; index?: number };
  /**
   * trace 里的思考正文存不存（`trace.reasoning`）：`all` 每轮都存、`off` 永不存、
   * `failed` 与不写一样只在失败/中断轮存。
   *
   * 为什么放在这份文件而不是启动期环境变量：这一项是**看完再决定要不要留**的调试旋钮，
   * 环境变量只能重启才能改，等于每次想看思考都要重启一次平台。
   */
  trace?: { reasoning?: TraceReasoningMode };
  /**
   * 平台基因贴在哪（`injection.genePlacement`）：`task` = 紧贴任务正文（默认）、`head` = 整段前缀最前。
   *
   * 为什么也是文件而不是环境变量：这一项是拿来对 A/B 的旋钮，而每次对照都要重启一次就没人会去测。
   */
  injection?: { genePlacement?: GenePlacement };
  /**
   * 智能体市场开关（`market.enabled`，默认开）。
   *
   * 放这里而不是环境变量：它是一个**用户可见的隐私开关**（访问市场会把 IP/UA/检索词发给
   * `MARKET_BASE_URL`），改完应当下一轮就生效。关闭后`GET /api/market/config` 仍可读，
   * 否则设置页再也读不到状态，开关就成了单向门。
   */
  market?: {
    enabled?: boolean;
    /** 自建 hub / 私有部署的基址；空 = 用缺省域名（或环境变量 `MARKET_BASE_URL`）。 */
    baseUrl?: string;
  };
  /**
   * 工具转后台闸门（`tools.backgroundSeconds`，默认 120 秒，`0` = 关掉）。
   *
   * 为什么在文件里：这是一项要「跑了卡不卡、慢不慢」边看边调的旋钮，环境变量每改一次都要重启，
   * 等于没人会去调。启动期环境变量 `PROTO_AGENT_TOOL_BACKGROUND_SECONDS` 仍能覆盖（装机/排障用），
   * 优先级：文件 > 环境变量 > 内置缺省。
   */
  tools?: {
    backgroundSeconds?: number;
    /**
     * `read` 的按内容定位参数（`pattern`）。缺省开；写 `false` 关掉（回到内置 read）。
     *
     * 放配置文件而不是环境变量：这是一项要对 A/B（同一个任务跑两臂比模型往返数）的旋钮，
     * 而 A/B 每切一次就重启一次平台的话没人会真去测。每建会话现读（与 `backgroundSeconds` 同口径）。
     */
    readPattern?: boolean;
    /**
     * 子代理（`subagent` 工具）的配额。用户 2026-11-15 定：**最多不能超过 5 个**。
     *
     * `enabled` 缺省 **false**：工具注册与不注册是两个世界（关掉时模型眼前根本没这个工具、不占上下文），
     * 所以先落地、灰度验证再默认开。`maxConcurrent` 的硬天花板 5 在 `runtime/subagent.ts` 里夹断。
     */
    subagents?: { enabled?: boolean; maxConcurrent?: number; maxPerTurn?: number; maxSeconds?: number; maxSteps?: number };
  };
}

/** 文件版全平台设置：`runtime/settings.json`。 */
export class GlobalSettingsStore {
  private readonly file: string;

  constructor(root: string) {
    this.file = path.join(root, "settings.json");
  }

  read(): GlobalSettings {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const raw = parsed as Record<string, unknown>;
    const out: GlobalSettings = {};
    const memory = raw.memory;
    if (memory && typeof memory === "object" && !Array.isArray(memory)) {
      const pick = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
      const hot = pick((memory as Record<string, unknown>).hot);
      const index = pick((memory as Record<string, unknown>).index);
      if (hot !== undefined || index !== undefined) out.memory = { ...(hot !== undefined ? { hot } : {}), ...(index !== undefined ? { index } : {}) };
    }
    const trace = raw.trace;
    if (trace && typeof trace === "object" && !Array.isArray(trace)) {
      const reasoning = reasoningModeFrom((trace as Record<string, unknown>).reasoning);
      if (reasoning) out.trace = { reasoning };
    }
    const injection = raw.injection;
    if (injection && typeof injection === "object" && !Array.isArray(injection)) {
      const placement = (injection as Record<string, unknown>).genePlacement;
      const picked: { genePlacement?: GenePlacement } = {};
      if (placement === "task" || placement === "head") picked.genePlacement = placement;
      if (Object.keys(picked).length) out.injection = picked;
    }
    const market = raw.market;
    if (market && typeof market === "object" && !Array.isArray(market)) {
      const enabled = (market as Record<string, unknown>).enabled;
      const baseUrl = (market as Record<string, unknown>).baseUrl;
      const picked: { enabled?: boolean; baseUrl?: string } = {};
      if (typeof enabled === "boolean") picked.enabled = enabled;
      if (typeof baseUrl === "string" && baseUrl.trim()) picked.baseUrl = baseUrl.trim();
      if (Object.keys(picked).length) out.market = picked;
    }
    const tools = raw.tools;
    if (tools && typeof tools === "object" && !Array.isArray(tools)) {
      const source = tools as Record<string, unknown>;
      const seconds = source.backgroundSeconds;
      const picked: NonNullable<GlobalSettings["tools"]> = {};
      // 只认数字：写 `"2m"` 这种不静默当默认——读侧容错，写侧会报错（见 routes/settings）。
      if (typeof seconds === "number" && Number.isFinite(seconds)) picked.backgroundSeconds = seconds;
      if (typeof source.readPattern === "boolean") picked.readPattern = source.readPattern;
      const subagents = source.subagents;
      if (subagents && typeof subagents === "object" && !Array.isArray(subagents)) {
        const fromSubagents = subagents as Record<string, unknown>;
        const pickedSub: NonNullable<NonNullable<GlobalSettings["tools"]>["subagents"]> = {};
        if (typeof fromSubagents.enabled === "boolean") pickedSub.enabled = fromSubagents.enabled;
        for (const key of ["maxConcurrent", "maxPerTurn", "maxSeconds", "maxSteps"] as const) {
          const value = fromSubagents[key];
          if (typeof value === "number" && Number.isFinite(value)) pickedSub[key] = value;
        }
        if (Object.keys(pickedSub).length) picked.subagents = pickedSub;
      }
      if (Object.keys(picked).length) out.tools = picked;
    }
    return out;
  }

  /**
   * 写入：**按域合并**，不动没传的键（`undefined` = 显式删掉这一域，`null` 同义）。
   *
   * 为什么必须合并：调用方大多只知道自己那一域——`POST /api/settings` 只传 `{ memory }`，
   * 市场开关只传 `{ market }`。原来的整份重写会让它们互相抹掉（2026-11-07 14-settings 评审的 P1：
   * 「保存记忆上限把市场开关、trace 旋钮、基因位置一起抹掉」），加一项新设置就再踩一次。
   */
  async save(next: GlobalSettings): Promise<GlobalSettings> {
    const merged: GlobalSettings = { ...this.read(), ...next };
    /**
     * `tools` 内部还要再合并一层：`backgroundSeconds` 与 `subagents.*` 是**互不相干的旋钮**，
     * 调用方只知道自己那一项（设置页保存子代理配额时不会带上转后台的秒数）。只把 `tools` 当整域替换
     * 就是 14-settings 那个老毛病换一层重演。子键传 `undefined` = 删掉这个子键。
     */
    const currentTools = this.read().tools;
    if (next.tools || currentTools) {
      const nextTools = next.tools ?? {};
      const tools = { ...currentTools } as NonNullable<GlobalSettings["tools"]>;
      if ("backgroundSeconds" in nextTools) {
        if (nextTools.backgroundSeconds === undefined) delete tools.backgroundSeconds;
        else tools.backgroundSeconds = nextTools.backgroundSeconds;
      }
      if ("readPattern" in nextTools) {
        if (nextTools.readPattern === undefined) delete tools.readPattern;
        else tools.readPattern = nextTools.readPattern;
      }
      // 子键同样逐级算：`subagents: undefined` = 删掉整组；给了 `subagents` 但某子键缺省 = 那个子键不动。
      if ("subagents" in nextTools) {
        if (nextTools.subagents === undefined || nextTools.subagents === null) delete tools.subagents;
        else {
          const subagents = { ...currentTools?.subagents, ...nextTools.subagents } as NonNullable<NonNullable<GlobalSettings["tools"]>["subagents"]>;
          for (const key of ["enabled", "maxConcurrent", "maxPerTurn", "maxSeconds", "maxSteps"] as const) {
            if (subagents[key] === undefined) delete subagents[key];
          }
          if (Object.keys(subagents).length > 0) tools.subagents = subagents;
          else delete tools.subagents;
        }
      }
      if (Object.keys(tools).length > 0) merged.tools = tools;
      else delete merged.tools;
    }
    const memory = merged.memory ?? {};
    const hot = typeof memory.hot === "number" && Number.isFinite(memory.hot) ? memory.hot : undefined;
    const index = typeof memory.index === "number" && Number.isFinite(memory.index) ? memory.index : undefined;
    const reasoning = reasoningModeFrom(merged.trace?.reasoning);
    const placement = merged.injection?.genePlacement;
    const injection = {
      ...(placement === "task" || placement === "head" ? { genePlacement: placement } : {}),
    };
    const seconds = merged.tools?.backgroundSeconds;
    const readPattern = merged.tools?.readPattern;
    const subagents: NonNullable<NonNullable<GlobalSettings["tools"]>["subagents"]> = {};
    if (typeof merged.tools?.subagents?.enabled === "boolean") subagents.enabled = merged.tools.subagents.enabled;
    for (const key of ["maxConcurrent", "maxPerTurn", "maxSeconds", "maxSteps"] as const) {
      const value = merged.tools?.subagents?.[key];
      if (typeof value === "number" && Number.isFinite(value)) subagents[key] = value;
    }
    const market: { enabled?: boolean; baseUrl?: string } = {};
    if (typeof merged.market?.enabled === "boolean") market.enabled = merged.market.enabled;
    if (typeof merged.market?.baseUrl === "string" && merged.market.baseUrl.trim()) market.baseUrl = merged.market.baseUrl.trim();
    const saved: GlobalSettings = {
      ...(hot === undefined && index === undefined ? {} : { memory: { ...(hot !== undefined ? { hot } : {}), ...(index !== undefined ? { index } : {}) } }),
      ...(reasoning ? { trace: { reasoning } } : {}),
      ...(Object.keys(injection).length ? { injection } : {}),
      ...(Object.keys(market).length ? { market } : {}),
      ...(typeof seconds === "number" && Number.isFinite(seconds) || Object.keys(subagents).length > 0 || typeof readPattern === "boolean"
        ? { tools: { ...(typeof seconds === "number" && Number.isFinite(seconds) ? { backgroundSeconds: seconds } : {}), ...(typeof readPattern === "boolean" ? { readPattern } : {}), ...(Object.keys(subagents).length > 0 ? { subagents } : {}) } }
        : {}),
    };
    await mkdir(path.dirname(this.file), { recursive: true });
    // 原子写（tmp + rename）：`writeFile` 是截断再写，中间有 0 字节窗口，断电会把「已关掉的市场
    // 开关」悄悄翻回开（07#3）。与 `agent-local.ts` / `market/store.ts` 同一口径。
    await writeFileAtomic(this.file, `${JSON.stringify(saved, null, 2)}\n`);
    return saved;
  }
}
