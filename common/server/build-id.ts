import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * 构建指纹：**本次启动实际跑的那一版代码**的摘要。
 *
 * 只算 UI 是不够的（旧的实现只哈希 `ui/dist/index.html`）：后端改一版部署上去，
 * 指纹一模一样，就看不出「新代码到底生效没有」——部署复核只能靠猜或去翻 dist 时间戳。
 * 所以这里把后端 `dist/` 与 UI 产物一起算进来。
 *
 * 用途有两处，都不需要它精确对应某个 commit，只需要「内容变了它就变」：
 * - 界面心跳比对，换了构建就刷新页面去拿新界面（`common/ui/src/connection.ts`）；
 * - 部署复核，确认 `:8091` 上跑的确实是刚装的那一版。
 */
async function collectFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    // 顶层是 `dist/common/...` 这种，相对路径进哈希，重排文件顺序不影响结果。
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await collectFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

export interface BuildIdInput {
  /** 平台根：后端产物在 `<repoRoot>/dist`。 */
  repoRoot: string;
  /** UI 产物目录：`<repoRoot>/common/ui/dist`，也允许被 `UI_DIST_DIR` 覆盖。 */
  uiDir: string;
}

/** 算不出来（例如源码树里还没构建）就返回 null，和旧行为一致：宁可没有，也不给一个假指纹。 */
export async function computeBuildId({ repoRoot, uiDir }: BuildIdInput): Promise<string | null> {
  const distDir = path.join(repoRoot, "dist");
  const groups: Array<{ label: string; dir: string }> = [
    { label: "dist", dir: distDir },
    { label: "ui", dir: uiDir },
  ];
  const hash = createHash("sha256");
  try {
    for (const group of groups) {
      const files = (await collectFiles(group.dir)).sort();
      for (const rel of files) {
        hash.update(`${group.label}/${rel}\0`);
        hash.update(await readFile(path.join(group.dir, rel)));
        hash.update("\0");
      }
    }
  } catch {
    return null;
  }
  return hash.digest("hex").slice(0, 12);
}
