#!/usr/bin/env node
/**
 * 构建前端，并把**产品站点基址**注入进去（`VITE_PRODUCT_BASE_URL`）。
 *
 * 为什么要有这个脚本：关于 / 帮助 / 首启门里的 8 个入口都是"完整 URL"，而域名还没定稿
 * （`putongagent.com` 处于 clientHold，点过去全是死链）。靠人手在命令行敲
 * `VITE_PRODUCT_BASE_URL=... npm run build` 一定会漏——漏的那次就发出一包死链。
 * 所以默认值写在这里（与 `common/ui/src/product-meta.ts` 的兜底同值），`npm run build`
 * 经它构建；域名定稿后改这一行即可（或用环境变量临时覆盖）。
 *
 * 用 node 而不是在 package.json 里写 `VAR=value cmd`：后者在 Windows 的 cmd 下不成立，
 * 而 Windows 包就是在 Windows 上构建的。
 */
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BASE_URL = (process.env.VITE_PRODUCT_BASE_URL ?? "https://venyao.cn").trim().replace(/\/+$/, "");
const MANIFEST = path.join(ROOT, "common", "ui", "dist", "product-meta.json");

console.log(`[ui] 产品站点基址：${BASE_URL}`);
const build = spawnSync("npm", ["--prefix", "common/ui", "run", "build"], {
  cwd: ROOT,
  stdio: "inherit",
  shell: true,
  env: { ...process.env, VITE_PRODUCT_BASE_URL: BASE_URL },
});
if (build.status !== 0) process.exit(build.status ?? 1);

// 硬前提：产物里必须有对外链接清单（`common/ui/vite.config.ts` 的插件写）。
// 服务端靠它放行 CSP 的 `connect-src`；少这一份，远程反馈会被浏览器静默拦掉，
// 而 curl 与测试都看不出来——所以这里当门禁，不是警告项。
if (!existsSync(MANIFEST)) {
  console.error(`[ui] 产物里没有 ${path.relative(ROOT, MANIFEST)}（CSP 将退回只允许同源，请查 vite 插件的 emitFile）`);
  process.exit(1);
}
const links = JSON.parse(readFileSync(MANIFEST, "utf8"));
console.log(`[ui] 远程反馈端点：${links.feedbackRemoteUrl}（CSP 会放行它的 origin）`);
