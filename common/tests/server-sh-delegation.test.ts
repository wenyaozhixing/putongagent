import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `common/scripts/server.sh` 只是 `common/scripts/server.mjs` 的 POSIX 薄壳：api 的启停状态
 * 必须只有一份真相。
 *
 * 2026-11-01 的现场：两份脚本各写各的 pidfile（`.run/api.pid` vs `$XDG_RUNTIME_DIR/proto-agent/api.pid`），
 * 于是平台正在跑时 `bash common/scripts/server.sh status` 报 `api stopped`（exit 0），
 * 与同时刻 `node common/scripts/server.mjs status` 的 `api up (pid …)` 直接矛盾。
 *
 * 只做静态断言、不 spawn：脚本一跑就会碰仓库里的 `.run/` 与真实平台进程，而这条测试要防的
 * 恰恰是「第二份 api 实现被写回来」这件事本身——它不需要把平台跑起来才能成立。
 */
const script = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "common", "scripts", "server.sh"),
  "utf8",
);

describe("common/scripts/server.sh 只做 server.mjs 的薄壳", () => {
  it("把 api 的启停状态交给 server.mjs", () => {
    expect(script).toContain("common/scripts/server.mjs");
  });

  it("不再自己起 api 进程", () => {
    expect(script).not.toContain("dist/common/server/main.js");
  });

  it("不再自建 api pidfile", () => {
    expect(script).not.toContain(".run/api.pid");
  });
});
