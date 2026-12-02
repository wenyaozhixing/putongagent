import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 内置浏览器搜索（`common/webcli`）是**运行期目录**，不是 `dist` 里的编译产物，所以每个打包入口都得
 * 自己在拷贝清单里列上它。三个入口各有一份清单，谁漏了都不报错——构建日志里少一行 `+ common/webcli`，
 * 装出来的平台上每个 Agent 就少一个 `web_search` 工具（2026-11-08 0.1.121 就这么漏发过一次：dev 装完
 * 才发现 `common/webcli` 根本不在包里，因为 `release.mjs` 那份清单没加）。
 *
 * 这条测试锁的是"清单有没有列上"，不是"包打得对不对"——真正的兜底是 release.mjs 里的存在性门禁。
 */
const ROOT = path.resolve(__dirname, "..", "..");

const ENTRYPOINTS = [
  { file: "common/scripts/release.mjs", why: "Linux/macOS 发行包 + dev 装机（install-and-restart 走它）" },
  { file: "common/scripts/package.mjs", why: "精简 payload" },
  { file: "common/desktop/lite/build.mjs", why: "Windows 精简安装包" },
];

describe("打包清单带上 common/webcli", () => {
  it("源目录存在（工具本体在仓库里）", () => {
    expect(existsSync(path.join(ROOT, "common", "webcli", "mcp.mjs"))).toBe(true);
    expect(existsSync(path.join(ROOT, "common", "webcli", "cli.mjs"))).toBe(true);
  });

  for (const { file, why } of ENTRYPOINTS) {
    it(`${file} 的拷贝清单里有 webcli（${why}）`, () => {
      const src = readFileSync(path.join(ROOT, file), "utf8");
      // 两种写法都算数：清单字符串 `"common/webcli"`，或 path.join("common", "webcli")。
      expect(/"common\/webcli"|"common",\s*"webcli"/.test(src)).toBe(true);
    });
  }
});
