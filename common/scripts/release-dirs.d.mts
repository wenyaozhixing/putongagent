/**
 * 手写声明：`release-dirs.mjs` 是给 node 打包脚本（`build.mjs` / `publish-win.mjs`）用的纯 ESM 脚本，
 * 而仓库 tsconfig 没开 `allowJs`，所以在这里补类型，让 vitest 用例（TS）也能 import 它。
 */
export interface ReleaseLine {
  readonly dir: readonly string[];
  readonly label: string;
  readonly npmScript: string;
  readonly publishScript: string;
  /**
   * 这条线的升级源（OSS 目录名：`<base>/releases/<feed>/`）。**逐线独占**：两条线共用一个 feed，
   * 那么那一个目录里的 `latest.yml` 就是两条线的公共出口——把测试变体的清单传上去，
   * 装了公开版的用户会被升成测试变体。没配就不知道往哪传（发布脚本会直说）。
   */
  readonly feed?: string;
}
export declare const RELEASE_LINES: Readonly<Record<string, ReleaseLine>>;
export declare function releaseLine(line: string): ReleaseLine;
export declare function releaseDir(root: string, os: string, line: string): string;
