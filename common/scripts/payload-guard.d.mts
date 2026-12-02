/**
 * 手写声明：`payload-guard.mjs` 是给 node 打包脚本（`package.mjs` / `release.mjs`）用的纯 ESM 脚本，
 * 而仓库 tsconfig 没开 `allowJs`，所以在这里补类型，让 vitest 用例（TS）也能 import 它。
 */
export declare const CHECKOUT_MARKERS: readonly string[];
export declare function assertNotACheckout(dir: string, label: string): void;
export declare function assertNoOrphanDist(root: string, label?: string): void;
export declare function assertNoPrivateData(dir: string, label?: string): void;
export declare function assertHasSharedPool(dir: string, label?: string): void;
export declare function ensurePoolVersionBumped(root: string, label?: string): { bumped: boolean; from: number | null; to: number | null; committed: boolean };
