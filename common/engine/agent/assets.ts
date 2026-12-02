import { open, readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";

/**
 * 资产白名单：**只有这些路径能进 git**。
 *
 * 为什么是白名单而不是 `.gitignore`：
 *
 * - `.gitignore` 是黑名单，天生滞后。`代码动画` 的 `.git` 有 98M，就是因为成片写进 `artifacts/`
 *   那阵子 ignore 里还没有这一条，`git add --all` 照单全收（见那次提交时的 `.gitignore` 只有
 *   `sessions/ memory/ __pycache__/`）。新增一类文件时，没人想到要补 ignore 就等于默认允许。
 * - ignore **对已跟踪文件无效**：`memory/README.md` 至今躺在 9 个 agent 的 HEAD 里，而 ignore 里
 *   明明有 `memory/`——一旦漏过一次，就永久补不回来。
 *
 * 白名单把语义翻过来：**不点名就永远进不去**，不需要任何人事先预料到会出现什么文件。
 *
 * 清单的来源不是猜的：模板源 `meta-agent` 的顶层全部条目，去掉状态类（`sessions/`、`memory/`、
 * `artifacts/`、`tasks/`）之后剩下的就是资产。平台自己也是同一口径——`repository.ts` 的
 * `ASSET_GROUP_ENTRIES` 里 `scripts` 是独立资产组，`evolution/experience/evaluation` 归在 memory 组。
 * `docs/` 曾经出现在这里，但**9 个 agent 一个都没有这个目录**（那是平台仓库自己的
 * `docs/详细设计/`），所以删掉了。
 *
 * 状态类之所以不是资产：`sessions/` 是对话（不进 git，导出时由 `transfer.ts` 单独打包）、
 * `memory/` 有 L1/L2 专门机制、`artifacts/` 是产物、`tasks/` 是过程记录、`.agent/local.json` 是机器
 * 本地设置（见 `workspace.ts` 的 `IGNORED_STATE` / `UNVERSIONED_OUTPUT` / `UNVERSIONED_WORK` /
 * `MACHINE_LOCAL`）。
 *
 * 这层只管「能不能进 git」，不管「工作区里能不能有」——有 `.gitignore` 负责让状态类不进
 * `git status`（否则工作区永远显示脏，平台和用户都会看到一个来历不明的改动）。
 *
 * `gene.local.md` 是唯一一个「模板里没有、但属于资产」的条目：它是 Agent 的后天层基因
 * （`INJECTED_ASSETS` 的一员，每轮注入；`self-upgrade` 明确不覆盖它），所以它只能由 Agent 自己
 * 写、也必须随 Agent 走。漏掉它的后果不是「少了版本管理」——`git_commit` 会整单拒收，一次
 * 提交里混进它就等于这次提交全废。
 *
 * `tasks/` **已移出白名单**（2026-11-12，用户决定「把 tasks 这个目录排除，加到 gitignore」）：
 * 起因是 `宣传运营` 导出弹窗显示资产 116MB，拆开看几乎全是 `tasks/<任务>/`——Chrome 渲染临时目录
 * 48MB、348 张中间帧 59MB、成片 5.6MB。过程记录不是资产：它随时可删、重做一次任务就能再生成。
 * `.gitignore` 侧由 `workspace.ts` 的 `UNVERSIONED_WORK` 统一补，导出侧由 `transfer.ts` 硬排除，
 * 三处必须是同一口径。要留下的结论写 `knowledge/`（事实）或 `skills/`（做法）；交付文件写
 * `sessions/attachments/`，渲染产物写 `artifacts/`。
 *
 * `gene.md` **已移出白名单**（2026-11-03）：核心基因改成平台级，就在共享池（`shared-pool/gene.md`），
 * 不再每个 Agent 一份。工作区里再出现这个文件名，要么是迁移前的遗留副本（池里没有平台基因时才会被
 * 读到，见 `session/injection.ts`），要么是摆错了地方——两种都不该进版本控制。留它在白名单里的话，
 * 一个 Agent 可以一本正经地提交一份**永远不会被读到**的基因，而那正是最难查的一类错。
 */
export const ASSET_PATHS = [
  "agent.md",
  "gene.local.md",
  "upgrade.md",
  ".gitignore",
  ".agent/manifest.yaml",
  ".agent/runtime.yaml",
  "skills/",
  "knowledge/",
  "workflows/",
  "scripts/",
  "panels/",
  "evaluation/",
  "evolution/",
  "experience/",
] as const;

/**
 * 已知**文本类**扩展名：命中就跳过内容嗅探，省一次读盘。
 *
 * 它不再是「允许清单」——真正的判据是**内容是不是文本**（{@link isTextualContent}）。之所以改成
 * 按内容判：第三方 skill 自带的参考源码（`skills/android-skills` 的 `.kt/.xml`、专利 skill 的
 * `.html/.css`）本来就是这个 skill 的正文，可它们的扩展名永远列不完，靠人点名必然遗漏——
 * 实测 16 个 `SKILL.md` 直接引用 `references/material3/*.kt`，而白名单只认 `.md/.py/...`。
 */
export const ASSET_EXTENSIONS = new Set([
  ".md", ".yaml", ".yml", ".json", ".mjs", ".js", ".ts", ".py", ".sh", ".txt",
  // 面板（`panels/<id>/`，设计 32）本来就是 HTML/CSS/JS 三件套，不加这两条就要多读一次盘才能判文本。
  // 它们早就应该在这里：判据本来就是"内容是不是文本"，`assets.ts` 上面对第三方法 skill 的注释也是这个理由。
  ".html", ".htm", ".css",
]);

/**
 * 产物扩展名黑名单：内容可能是文本，但语义上是**产物**，一律不进 git。
 *
 * 二进制产物不需要列（内容嗅探会拒），这里只收「文本形式的产物」——运行日志、编辑器临时文件、
 * 构建产物映射表。
 */
export const ARTIFACT_EXTENSIONS = new Set([
  ".log", ".tmp", ".bak", ".swp", ".swo", ".orig", ".rej", ".pid", ".stackdump", ".map",
]);

/**
 * 单个资产文件的上限。挡住「改名成 `.md` 的大文件」和数据集误入——正常的 skill 文档/脚本是几 KB。
 */
export const MAX_ASSET_BYTES = 1024 * 1024;

/** 嗅探文本用的样本大小：前 8KB 足够分辨文本与二进制。 */
const TEXT_SAMPLE_BYTES = 8192;

/** 一个文件用来判定的证据；只给路径也能判（目录 / 点名的单文件 / 已知文本扩展名）。 */
export interface AssetSample {
  exists?: boolean;
  isFile?: boolean;
  size?: number;
  /** 文件开头若干字节；有它才能确认「不是文本类」。 */
  head?: Buffer;
}

/** 统一成 git 的斜杠风格，去掉 `./` 前缀。 */
function normalize(relative: string): string {
  return relative.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 这个路径是不是资产（白名单判定，不看文件是否存在）。 */
export function isAssetPath(relative: string): boolean {
  const target = normalize(relative);
  if (!target || target.startsWith("/") || target.split("/").includes("..")) return false;
  return ASSET_PATHS.some((entry) => (entry.endsWith("/") ? target.startsWith(entry) : target === entry));
}

/**
 * 这段字节像不像文本。
 *
 * 判据：无 NUL、能按 UTF-8 解码（截断产生的不完整尾字符容忍）、无 C0 控制字符（`\t\n\r` 除外）。
 * 二进制产物 `.jpg/.png/.mp4/.zip/.pyc` 全部倒在这一条上，不需要靠扩展名枚举。
 */
export function isTextualContent(head: Buffer): boolean {
  if (!head.length) return true;
  if (head.includes(0)) return false;
  // 样本截断可能切在多字节字符中间：末尾最多 3 字节按「可能不完整」逐字节回退。
  for (let cut = 0; cut <= 3 && cut < head.length; cut += 1) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, head.length - cut));
      return !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text);
    } catch { /* 尾部不完整，少切一点再试 */ }
  }
  return false;
}

/** 读一个路径用于判定的证据（不存在 / 目录 / 空文件都能区分）。 */
export async function readAssetSample(absolute: string): Promise<AssetSample> {
  const handle = await open(absolute, "r").catch(() => undefined);
  if (!handle) return { exists: false, isFile: false };
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { exists: true, isFile: false, size: info.size };
    const buffer = Buffer.alloc(Math.min(info.size, TEXT_SAMPLE_BYTES));
    const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, 0) : { bytesRead: 0 };
    return { exists: true, isFile: true, size: info.size, head: buffer.subarray(0, bytesRead) };
  } catch {
    return { exists: true, isFile: false };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 拒绝理由（人话，直接给用户/Agent 看），`undefined` = 允许。
 *
 * 传不传 `sample` 跨度很大：只给路径时只能判「白名单 + 已知文本扩展名」，真正的「文本类都可以」
 * 靠 `head`——所以提交与 fork 两条路都先 {@link readAssetSample} 再判，不靠猜。
 */
export function assetViolation(relative: string, sample: AssetSample = {}): string | undefined {
  const target = normalize(relative);
  if (!isAssetPath(target)) {
    return `不是资产，拒绝提交：${target}（只认 ${ASSET_PATHS.join(" ")}）——交付写 sessions/attachments/<会话>，产物写 artifacts/，中间件写 tmp/，过程记录写 tasks/`;
  }
  // 目录本身（`skills/`）放行：里面每个文件由「add 之后读 `diff --cached`」逐个校验，那才是真校验。
  if (target.endsWith("/")) return undefined;
  // 白名单里的单个文件（`agent.md`、`.gitignore` 等）本来就是点名的，内容不用再查。
  if (!ASSET_PATHS.some((entry) => entry.endsWith("/") && target.startsWith(entry))) return undefined;
  if (sample.size !== undefined && sample.size > MAX_ASSET_BYTES) {
    return `资产文件超过 ${MAX_ASSET_BYTES / 1024 / 1024}MB：${target}（${(sample.size / 1024 / 1024).toFixed(1)}MB）——大文件请写 artifacts/（中间件写 tmp/）`;
  }
  const name = target.slice(target.lastIndexOf("/") + 1);
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
  // 已知文本扩展名：快路径，省一次读盘。
  if (extension && ASSET_EXTENSIONS.has(extension)) return undefined;
  // 产物：内容再像文本也不收。
  if (ARTIFACT_EXTENSIONS.has(extension)) {
    return `资产目录不收产物：${target}（${extension} 是运行/构建产物）——产物写 artifacts/，中间件写 tmp/`;
  }
  // 目录路径（未给样本、末段又没有扩展名）放行：审批范围常以目录形式给出，里面每个文件另外判。
  if (!extension && sample.isFile !== true) return undefined;
  if (!sample.head) {
    return `资产目录里不收这种文件：${target}（只收文本类：扩展名 ${[...ASSET_EXTENSIONS].join(" ")} 之外的需按内容判定）——产物写 artifacts/，中间件写 tmp/`;
  }
  if (!isTextualContent(sample.head)) {
    return `资产目录不收二进制文件：${target}（只收文本类资产）——产物写 artifacts/，中间件写 tmp/`;
  }
  return undefined;
}

/**
 * 剔掉一个**导出副本**里的非资产文件，返回被删掉的相对路径。
 *
 * 为什么需要它：`fork` 的流程是「导出某个 revision → `git init` → `addAll()` 全量入索引」，
 * 而 `addAll` 按白名单逐文件校验。白名单是**后来**才有的机制，存量 Agent 的历史提交里已经躺着
 * 非资产文件（旧版平台 `git add --all` 时期装进来的第三方 skill 参考文件：`.kt/.xml/.pftxt/.jpg`），
 * 于是出现「源仓库自身完全正常、复制它却必然失败」——实测 `meta-agent` 的 `skills/android-skills`
 * 与 `skills/patent-disclosure-skill` 合计 122 个这类文件，`fork` 与 `create`（新建 Agent 同样从
 * meta-agent fork）一起报 500。历史无法重写（那是别人的仓库），所以只能让**副本**丢掉这些文件。
 *
 * 判据与 {@link assetViolation} 完全一致（白名单 + 扩展名 + 体积）：「能被接受提交的」一律留下，
 * 「本来就进不了 git 的」一律移除。**必须真删而不是留着不管**：留下未跟踪文件会让子工作区永远脏
 * （导出一份脏 Agent，它也每次都要翻一遍才知道没改过什么）。
 */
export async function pruneNonAssetFiles(root: string): Promise<string[]> {
  const removed: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      // `.git` 是仓库自身，不是内容；导出的副本里本来没有，仍显式跳过以免误伤。
      if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        await walk(absolute);
        continue;
      }
      const relative = path.relative(root, absolute);
      const sample = entry.isFile() ? await readAssetSample(absolute) : undefined;
      if (!assetViolation(relative, sample)) continue;
      await rm(absolute, { force: true });
      removed.push(normalize(relative));
    }
    // 删完文件后回头清空目录：`git` 不跟踪空目录（副本仍然干净），但子 Agent 磁盘上留一堆空壳
    // 目录会误导后续排查（`skills/android-skills/repo/...` 曾有一整串）。只删本次变空的，
    // 非空时 `rmdir` 失败即忽略。
    if (path.resolve(dir) !== path.resolve(root)) await rmdir(dir).catch(() => undefined);
  }
  await walk(root);
  return removed;
}
