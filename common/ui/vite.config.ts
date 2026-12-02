import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { resolveProductLinks } from "./product-links";

/**
 * 图标 URL 带版本号。
 *
 * 为什么必须带：Chromium 的 favicon 数据库会长期保留 `/favicon.ico` 这一条记录，
 * 换图后老窗口/老任务栏仍显示旧图标（实测：0.1.89 装上后窗口图标还是 10 月 20 日那版树）。
 * 带上 `?v=<版本>`，每次发版就是一个新 URL，浏览器必然重新拉取；静态服务按 pathname 匹配，
 * 查询串不影响命中（common/server/static.ts）。
 */
const appVersion = (
  JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")) as { version: string }
).version;

function iconVersion(): Plugin {
  return {
    name: "proto-agent-icon-version",
    transformIndexHtml(html) {
      return html
        .replace('href="/favicon.ico"', `href="/favicon.ico?v=${appVersion}"`)
        .replace('href="/apple-touch-icon.png"', `href="/apple-touch-icon.png?v=${appVersion}"`);
    },
  };
}

/**
 * 把**本包界面实际使用的对外链接**写进产物（`dist/product-meta.json`）。
 *
 * 服务端（`common/server/static.ts`）会读这个文件决定 CSP 的 `connect-src`：静态层与界面是同一个
 * 端口上的两个部分，CSP 放行的远程源必须跟界面真要访问的端点一致，而**唯一能同时知道
 * `VITE_PRODUCT_BASE_URL` / `VITE_FEEDBACK_URL` 覆盖结果的地方就是构建这一刻**。服务端不许再抄一份
 * 默认域（抄了就会在换域名那天漏改，或在自定义接收端时把请求拦在浏览器里）。
 *
 * 用 `emitFile` 而不是完事后再写文件：它跟着 outDir 走，桌面壳/精简包换输出目录也不会漏。
 */
function productLinksMeta(): Plugin {
  let mode = "production";
  let envDir = process.cwd();
  return {
    name: "proto-agent-product-links",
    apply: "build",
    configResolved(config) {
      mode = config.mode;
      envDir = config.envDir;
    },
    generateBundle() {
      // `loadEnv` 与界面看到的 `import.meta.env` 同源：.env 文件 + 命令行的 VITE_* ，后者优先。
      const links = resolveProductLinks(loadEnv(mode, envDir, "VITE_"));
      this.emitFile({ type: "asset", fileName: "product-meta.json", source: `${JSON.stringify(links, null, 2)}\n` });
    },
  };
}

export default defineConfig({
  plugins: [react(), iconVersion(), productLinksMeta()],
  server: {
    port: 8092,
    proxy: {
      "/api": "http://localhost:8091",
    },
  },
});
