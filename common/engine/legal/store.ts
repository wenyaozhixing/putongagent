import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 「用户同意过哪一版条款」的持久化记录 —— `<dataRoot>/legal-acceptance.json`。
 *
 * 为什么不能只存浏览器 `localStorage`：`localStorage` 是**按 origin** 分的，而 origin 带端口。
 * `API_PORT` 一换（或用户清了站点数据、换浏览器打开同一个平台）同意记录就"没了"——轻则反复重弹，
 * 重则用户以为自己同意过、而系统里没有任何记录（合规上等于没同意）。所以真相放在数据目录里：
 * 换端口、换浏览器、重装程序都不丢，删数据目录才没有——这与隐私承诺（数据只在本机）一致。
 *
 * 界面侧的 `localStorage` 只当**缓存**：读到服务端结果后覆盖它（见 `common/ui/src/components/legal-gate.tsx`）。
 *
 * 记录里的 `acceptedAt` 是"哪天同意的"，`platform` 是"在哪类系统上同意的"，都只为出问题时说得清；
 * **不记** IP、机器名、用户名这些东西——本产品没有遥测，这个文件也不该变成一个小遥测。
 */
export interface LegalAcceptanceRecord {
  /** 文档 id → 当时同意的版本（随包文本 front matter 的 `updated`）。 */
  versions: Record<string, string>;
  /** ISO 时间戳。 */
  acceptedAt: string;
  /** 操作系统标识（win32 / linux / darwin，由路由层从 `platforms/index.ts` 取）；老记录里可能没有。 */
  platform?: string;
}

/** 宽松读取：文件缺失、损坏、格式不对一律当"没同意过"（宁可再问一次，不误判为已同意）。 */
export class LegalAcceptanceStore {
  private readonly file: string;

  constructor(dataRoot: string) {
    this.file = path.join(dataRoot, "legal-acceptance.json");
  }

  /** 文件路径，供诊断/关于页说明记录存在哪（不做通用读写）。 */
  get path(): string {
    return this.file;
  }

  async get(): Promise<LegalAcceptanceRecord | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.file, "utf8"));
    } catch {
      return null;
    }
    try {
      return normalizeAcceptance(parsed);
    } catch {
      return null;
    }
  }

  async save(input: unknown): Promise<LegalAcceptanceRecord> {
    const record = normalizeAcceptance(input);
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    return record;
  }
}

/**
 * 校验并规范化一条接受记录。**只接受形状对得上的东西**：这个接口是本机的，但"本机"不等于
 * "可信"——页面被脚本改过、或用户手改文件，都不该让一条畸形记录变成"已同意"。
 */
export function normalizeAcceptance(input: unknown): LegalAcceptanceRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("接受记录不是对象");
  const value = input as Record<string, unknown>;
  const versions = value.versions;
  if (!versions || typeof versions !== "object" || Array.isArray(versions)) throw new Error("接受记录缺 versions");
  const clean: Record<string, string> = {};
  for (const [id, version] of Object.entries(versions as Record<string, unknown>)) {
    // 文档 id 只认小写字母与连字符（`third-party` 就是最长的那种）；版本号是短字符串。
    if (!/^[a-z][a-z-]{0,31}$/.test(id)) throw new Error(`不认识的文档 id：${id}`);
    if (typeof version !== "string" || !version.trim() || version.length > 32) throw new Error(`${id} 的版本号不合法`);
    clean[id] = version.trim();
  }
  if (!Object.keys(clean).length) throw new Error("接受记录里没有任何一份文档");
  const acceptedAt = typeof value.acceptedAt === "string" && value.acceptedAt ? value.acceptedAt : new Date().toISOString();
  if (Number.isNaN(Date.parse(acceptedAt))) throw new Error("acceptedAt 不是时间");
  const record: LegalAcceptanceRecord = { versions: clean, acceptedAt: new Date(acceptedAt).toISOString() };
  if (typeof value.platform === "string" && value.platform) record.platform = value.platform.slice(0, 32);
  return record;
}
