#!/usr/bin/env node
// 打包产物目录的**唯一来源**。
//
// 为什么值得单独一个文件：每条打包线必须**独占**自己的产物目录。曾经 Windows 精简版（NSIS）与
// 另一条同样叫「精简版」的线都写 `release/windows/lite/`，两个安装包同名 → 后打的**静默覆盖**前一个，
// 而这种错要到用户在干净机器上装完、发现装的是另一种包才暴露。
//
// 现在一处定义，`common/desktop/lite/build.mjs`、`common/desktop/lite-macos/build.mjs`、
// `common/scripts/publish-win.mjs`、`publish-mac.mjs` 都从这里取名；`common/tests/release-dirs.test.ts`
// 守着「任意两条线不共用目录」和「脚本必须 import 本文件，不许再把路径写死一遍」。
import path from "node:path";

/**
 * 现行三条打包线（`lite` 这条的目录名同时用于 macOS 的精简包：`release/macos/lite/`）。
 * `dir` 是该线独占的子目录；`label` / `npmScript` / `publishScript` 只用于日志与报错提示。
 */
export const RELEASE_LINES = {
  /**
   * 升级源（OSS 上的目录名，`<base>/releases/<feed>/`）**逐线独占**。
   *
   * 为什么要写在这里：公开包与测试变体曾经共用 `releases/win/`——那一个目录里只能放一份
   * `latest.yml`，谁后传谁生效。于是一旦把 `lite-dsh` 测试版的清单传上去，**已经装了公开版
   * 的用户会被升成测试变体**（多出一个运行时、界面还显示运行时选择器）。目录分开了，这种
   * 「传错一份 yml 就把公开用户变成小白鼠」的路才真正断掉。新增变体时先在这里给它一条源。
   */
  /** Windows 精简版：NSIS + 系统 Edge，无 Electron。**对外公开的那条线**。 */
  lite: {
    dir: ["lite"],
    label: "Windows 精简版 · NSIS + 系统 Edge",
    npmScript: "package:win:lite",
    publishScript: "publish:win:lite",
    feed: "win",
  },
  /** Windows 精简版 + 随包 dsh：同一个 NSIS 线，只是 payload 多带 `vendor/dsh`、界面显示两个运行时。 */
  "lite-dsh": {
    dir: ["lite-dsh"],
    label: "Windows 精简版 + 随包 dsh",
    npmScript: "package:win:lite:dsh",
    publishScript: "publish:win:lite:dsh",
    // **独立源**，绝不与公开线（`win`）共用：这条线是内部测试变体。
    feed: "win-dsh",
  },
  /** Windows 精简版 + 预装 claude-acp 驱动（`--with-claude-acp` 变体）。 */
  "lite-acp": {
    dir: ["lite-acp"],
    label: "Windows 精简版 + 预装 claude-acp",
    npmScript: "package:win:lite:acp",
    publishScript: "publish:win:lite:acp",
  },
};

/** 取某条线的定义。未知名字直接抛——绝不静默退回某个默认目录，那正是会静默互覆的写法。 */
export function releaseLine(line) {
  const found = RELEASE_LINES[line];
  if (!found) throw new Error(`未知的打包线：${line}（可选：${Object.keys(RELEASE_LINES).join(" / ")}）`);
  return found;
}

/** 产物目录：`<root>/release/<os>/<该线独占的子目录>`。os 取 `windows` / `macos`。 */
export function releaseDir(root, os, line) {
  return path.join(root, "release", os, ...releaseLine(line).dir);
}
