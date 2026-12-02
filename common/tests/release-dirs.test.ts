import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RELEASE_LINES, releaseDir, releaseLine } from "../scripts/release-dirs.mjs";

/**
 * 打包产物目录的护栏。
 *
 * 防的是一件**静默出错**的事：两条打包线的产物落进同一个目录，安装包同名 → 后打的覆盖前一个，
 * 而且要到用户在干净机器上装完才发现装错了包（曾经 Windows 精简版与 Electron 精简版都写
 * `release/windows/lite/`）。所以这里断言任意两条线目录不同，并钉住「目录名只在一处定义」。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("打包线产物目录", () => {
  it("每条线都在，且任意两条不共用目录（同名安装包会静默互覆）", () => {
    // 精简线按运行时变体分两条：`lite`（只有 pi-sdk，界面不显示运行时层）与 `lite-dsh`
    // （随包 dsh，显示 pi-sdk + dsh）。两个变体同一个版本号、同一个文件名，落进同一个目录就会
    // 静默互覆——这正是本文件要防的事。
    expect(Object.keys(RELEASE_LINES).sort()).toEqual(["lite", "lite-acp", "lite-dsh"]);
    const dirs = Object.values(RELEASE_LINES).map((line) => line.dir.join("/"));
    expect(new Set(dirs).size).toBe(dirs.length);
    // 嵌套也不行：外层目录被清空/清扫时会把里层的产物一起带走。
    for (const a of dirs) {
      for (const b of dirs) {
        if (a !== b) expect(b.startsWith(`${a}/`), `${b} 嵌在 ${a} 里`).toBe(false);
      }
    }
  });

  it("releaseDir 拼在 release/<os>/ 下，三条线互不重合", () => {
    const dirs = ["lite", "lite-dsh", "lite-acp"].map((line) => releaseDir("/r", "windows", line));
    expect(dirs).toEqual([
      path.join("/r", "release", "windows", "lite"),
      path.join("/r", "release", "windows", "lite-dsh"),
      path.join("/r", "release", "windows", "lite-acp"),
    ]);
    expect(new Set(dirs).size).toBe(3);
    // 平台目录也参与拼装：同一线在 macOS 上不能落到 windows 下（macOS 精简包走的正是 `lite` 这条线）。
    expect(releaseDir("/r", "macos", "lite")).toBe(path.join("/r", "release", "macos", "lite"));
  });

  it("未知的线直接抛错，不静默退回某个默认目录", () => {
    expect(() => releaseLine("nope")).toThrow(/未知的打包线/);
    expect(() => releaseDir("/r", "windows", "nope")).toThrow(/未知的打包线/);
  });

  // 反面教训：公开精简包与 `lite-dsh` 测试变体曾经共用 `releases/win/`。那一个目录只放得下一份
  // latest.yml，于是把测试版的清单传上去，**已经装了公开版的用户会被升成测试变体**（多一个运行时、
  // 界面还多出运行时选择器）——人根本不会意识到自己被当成了小白鼠。
  it("精简版与它的 dsh 变体各有独立升级源，且与 package.json 的 --update-url 一致", () => {
    const lite = releaseLine("lite").feed;
    const dsh = releaseLine("lite-dsh").feed;
    expect(lite).toBeTruthy();
    expect(dsh).toBeTruthy();
    expect(dsh).not.toBe(lite);

    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const feedOf = (script: string): string | null => /--update-url\s+(\S+)/.exec(pkg.scripts[script] ?? "")?.[1] ?? null;
    // 打包时写进 `update-feed.json` 的源就是发布时该传的那个目录：两边必须字面一致。
    expect(feedOf("package:win:lite")).toBe(`https://protoagent.oss-cn-beijing.aliyuncs.com/releases/${lite}/`);
    expect(feedOf("package:win:lite:dsh")).toBe(`https://protoagent.oss-cn-beijing.aliyuncs.com/releases/${dsh}/`);
  });

  it("三条线的脚本都从 release-dirs.mjs 取目录，不许再各写一遍", () => {
    // 与 payload-guard.test.ts 同一套做法：路径写死过一次就会再撞一次，所以从源码上看它有没有 import。
    for (const rel of ["common/desktop/lite/build.mjs", "common/desktop/lite-macos/build.mjs", "common/scripts/publish-win.mjs", "common/scripts/publish-mac.mjs"]) {
      const src = readFileSync(path.join(ROOT, rel), "utf8");
      expect(src, `${rel} 应 import release-dirs.mjs`).toMatch(/release-dirs\.mjs/);
    }
  });
});
