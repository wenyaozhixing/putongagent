/**
 * 「我同意过哪一版条款」的本地记录 —— **缓存层**。
 *
 * **真相不在这里**：接受记录由服务端持久化在 `<dataRoot>/legal-acceptance.json`
 * （`GET/PUT /api/legal/acceptance`，见 `common/engine/legal/store.ts`）。原因很实在：
 * `localStorage` 是**按 origin** 分的，而 origin 带端口。`API_PORT` 一变、用户清了站点数据、
 * 或换一个浏览器打开同一个平台，记录就"没了"——轻则反复重弹，重则用户以为自己同意过、
 * 系统里却没有任何记录（合规上等于没同意）。
 *
 * 所以这里的角色只有两个：
 * - 缓存：服务端答上来之后覆盖它（`cacheAcceptance`），下次启动在服务端响应之前可以先用它垫一下；
 * - 兜底：服务端**暂时够不着**（后端还在起）时，用缓存决定要不要拦人——绝不因为一次网络抖动
 *   把已经同意过的用户锁在门外。而服务端一旦明确回"没有记录"，缓存立刻作废、重新确认。
 *
 * 判据是**逐份文档比版本号**，而不是一个全局布尔：
 * - 首启：三份都没有记录 → 必弹；
 * - 某一份文本改了（`updated` 升级）→ 只有它会让同意失效，弹一次新的；
 * - 版本号没变 → 永不重复骚扰。
 */

import { ACCEPTANCE_DOCS, LEGAL_DOCS, legalVersions, type LegalDocId } from "./index";
import { currentLocale, translate } from "../i18n";

export const LEGAL_ACCEPT_KEY = "legalAcceptedVersion";

export interface LegalAcceptance {
  /** 文档 id → 当时同意的版本（front matter 的 `updated`）。 */
  versions: Record<string, string>;
  /** ISO 时间戳：出问题时能说清"哪台机器哪天同意的"。 */
  acceptedAt: string;
}

/** 只依赖 `getItem`/`setItem`，测试里给个假 store 就能跑（不需要 jsdom）。 */
export type AcceptanceStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

/** 读缓存；坏数据（旧格式、手改过、不是 JSON）一律当"没有记录"。 */
export function readAcceptance(store: AcceptanceStore | null): LegalAcceptance | null {
  let raw: string | null = null;
  try { raw = store?.getItem(LEGAL_ACCEPT_KEY) ?? null; } catch { return null; }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LegalAcceptance> | null;
    const versions = parsed?.versions;
    if (!versions || typeof versions !== "object") return null;
    const clean: Record<string, string> = {};
    for (const [id, version] of Object.entries(versions)) {
      if (typeof version === "string") clean[id] = version;
    }
    return { versions: clean, acceptedAt: typeof parsed?.acceptedAt === "string" ? parsed.acceptedAt : "" };
  } catch { return null; }
}

/** 当前这一版的记录（要提交给服务端的那份）。 */
export function buildAcceptance(at: Date = new Date()): LegalAcceptance {
  return { versions: legalVersions(), acceptedAt: at.toISOString() };
}

/** 写缓存。返回写下的记录，调用方拿它去提交服务端。 */
export function writeAcceptance(store: AcceptanceStore | null, at: Date = new Date()): LegalAcceptance {
  const next = buildAcceptance(at);
  try { store?.setItem(LEGAL_ACCEPT_KEY, JSON.stringify(next)); } catch { /* 存不下也不能崩：这次会话里已经同意过了 */ }
  return next;
}

/** 把服务端的权威记录写回缓存（含清空：服务端说没有，缓存就不该还留着）。 */
export function cacheAcceptance(store: AcceptanceStore | null, record: LegalAcceptance | null): void {
  try {
    if (record) store?.setItem(LEGAL_ACCEPT_KEY, JSON.stringify(record));
  } catch { /* 缓存写不进去只是下次要多问一次，不是故障 */ }
}

/**
 * 还差哪几份没同意（空数组 = 都同意过了）。顺序按 {@link ACCEPTANCE_DOCS}，界面直接用。
 */
export function outdatedDocs(accepted: LegalAcceptance | null): LegalDocId[] {
  if (!accepted) return [...ACCEPTANCE_DOCS];
  return ACCEPTANCE_DOCS.filter((id) => accepted.versions[id] !== LEGAL_DOCS[id].version);
}

/** 本地时间 `YYYY-MM-DD HH:mm`（用户看的时间必须是他自己的时区，不是 UTC）。 */
export function formatAcceptedAt(acceptedAt: string): string {
  const at = new Date(acceptedAt);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** 关于页那一行：`已同意 3 份 · 2026-10-21 14:03`；没同意过就如实写「未同意」。 */
export function acceptanceSummary(accepted: LegalAcceptance | null): string {
  if (!accepted) return translate(currentLocale(), "acceptance.notAccepted");
  const count = ACCEPTANCE_DOCS.filter((id) => typeof accepted.versions[id] === "string").length;
  const at = formatAcceptedAt(accepted.acceptedAt);
  return at
    ? translate(currentLocale(), "acceptance.summary", { count, at })
    : translate(currentLocale(), "acceptance.summaryNoDate", { count });
}
