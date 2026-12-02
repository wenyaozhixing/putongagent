#!/usr/bin/env node
// 自查/自动修正：共享池内容变了，`version` 有没有跟着 +1。
//
//   node common/scripts/pool-version-check.mjs      # 变了就自动 +1（并尽量提交这一行），永远退出 0
//
// 打包脚本（`release.mjs` / `package.mjs` / `desktop/lite/build.mjs`）内部已经调同一个入口，
// 这个独立入口是给人和跨机器构建的**宿主侧**用的：Windows/macOS 的打包在 guest/Mac 上跑，
// 那两份源码树没有 git（`git rev-parse` 失败 → 入口会跳过、什么都不做），所以必须由宿主在
// 同步源码**之前**先跑一次——macOS 那条线用 `git archive HEAD` 同步，晚于提交的 +1 不会随包发出去。
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePoolVersionBumped } from "./payload-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const result = ensurePoolVersionBumped(ROOT, "打包");
if (!result.bumped) console.log("共享池版本号 OK：内容与 version 一致");
