/**
 * 手写声明：`harden.mjs` 是给 node 打包脚本（`release.mjs` / `package.mjs` / lite `build.mjs`）用的
 * 纯 ESM 脚本，而仓库 tsconfig 没开 `allowJs`，所以在这里补类型，让 vitest 用例（TS）也能 import 它。
 */
export declare const DEFAULT_HARDEN_DIRS: readonly string[];
export declare function hardenEnabled(args?: string[], env?: NodeJS.ProcessEnv): boolean;
export declare function stripSourceMappingURL(code: string): string;
export declare function hasTrailingSourceMappingURL(code: string): boolean;
export interface HardenOptions {
  symbolsDir?: string;
  dirs?: readonly string[];
  minify?: boolean;
  keepNames?: boolean;
  stripDeclarations?: boolean;
  dryRun?: boolean;
}
export interface HardenStats {
  files: number;
  bytesBefore: number;
  bytesAfter: number;
  maps: number;
  removed: number;
}
export declare function hardenTree(root: string, options?: HardenOptions): Promise<HardenStats>;
export interface StripMapsStats {
  files: number;
  bytes: number;
}
export declare function stripSourceMaps(root: string, options?: { dirs?: readonly string[] }): Promise<StripMapsStats>;
export declare function formatStats(stats: HardenStats): string;
