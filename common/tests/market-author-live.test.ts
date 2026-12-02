import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MarketAccount } from "../engine/market/auth.js";
import { MarketClient, MarketError } from "../engine/market/client.js";

/**
 * 作者链路的真链路验收：**打真 hub**（HTTP + multipart + 真 zip 体检），不用桩。
 *
 * 默认跳过（依赖一个本地/测试环境在跑）。手动跑：
 *
 *   HUB_DATA_DIR=/tmp/hubauthor HUB_TEST_MODE=1 HUB_TEST_TOKEN=t0ken \
 *     python -m uvicorn hub.app:create_app --factory --port 8110 &
 *   MARKET_AUTHOR_LIVE=1 MARKET_BASE_URL=http://127.0.0.1:8110 MARKET_TEST_TOKEN=t0ken \
 *     npx vitest run common/tests/market-author-live.test.ts
 *
 * 它只往临时目录写 token，不碰真实 `agents/`；商品留在测试库里，slug 带随机后缀。
 */
const LIVE = process.env.MARKET_AUTHOR_LIVE === "1";
const BASE = process.env.MARKET_BASE_URL ?? "http://127.0.0.1:8110";
const TEST_TOKEN = process.env.MARKET_TEST_TOKEN ?? "";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

/** 造一个和产品导出同构的最小包：只有 agent.md + repo.bundle，所以 hasScripts 应为 false。 */
async function makePack(root: string): Promise<string> {
  const src = path.join(root, "src");
  await writeFile(path.join(root, "keep"), "", "utf8").catch(() => undefined);
  execFileSync("mkdir", ["-p", src]);
  git(src, "init", "-q", "--initial-branch=main");
  git(src, "config", "user.email", "t@example.com");
  git(src, "config", "user.name", "t");
  await writeFile(path.join(src, "agent.md"), "# 真链路测试智能体\n", "utf8");
  git(src, "add", "agent.md");
  git(src, "commit", "-q", "-m", "init");
  const bundle = path.join(src, "repo.bundle");
  git(src, "bundle", "create", bundle, "HEAD");
  const pack = path.join(root, "pack.zip");
  execFileSync("sh", ["-c", `cd '${src}' && zip -q '${pack}' repo.bundle agent.md`]);
  return pack;
}

async function signIn(email: string, runtime: string): Promise<MarketAccount> {
  const account = new MarketAccount(new MarketClient({ baseUrl: BASE, version: "live-test" }), runtime, { clientName: "live-test" });
  await account.requestCode(email);
  const { code } = await account["client"].request<{ code: string }>("/api/v1/auth/_test/code", {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-token": TEST_TOKEN },
    body: JSON.stringify({ email }),
  });
  expect(code).toMatch(/^\d{6}$/);
  await account.verifyCode(email, code);
  return account;
}

describe.skipIf(!LIVE)("作者真链路", () => {
  it("登录 → 上传真包 → 建档进审核 → 我的商品有审核意见字段 → 别人拿不到", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "author-live-"));
    dirs.push(root);
    const pack = await makePack(root);
    const slug = `live-test-${Date.now().toString(36)}`;
    const owner = await signIn(`live-${Date.now()}@example.com`, path.join(root, "runtime-owner"));

    const upload = await owner.upload(pack);
    expect(upload.uploadId).toBeGreaterThan(0);
    expect(upload.hasScripts).toBe(false);
    expect(upload.sha256).toMatch(/^[0-9a-f]{64}$/);

    const created = await owner.createAgent({
      slug,
      title: "真链路测试智能体",
      summary: "只用来验链路",
      descriptionMd: "## 它能干什么\n验链路",
      tags: ["测试"],
      priceCents: 0,
      license: "personal-use",
      version: "1.0.0",
      changelog: "首个版本",
      uploadId: upload.uploadId,
      submit: true,
      rightsConfirmed: true,
    });
    expect(created.agent).toMatchObject({ slug, status: "review", priceCents: 0 });
    expect(created.agent.reviewNote).toBe("");

    const mine = await owner.myAgent(slug);
    expect(mine.latestVersion).toBe("1.0.0");

    // 别的作者看不到、也改不动（上游按 404 回，不泄露存在性）
    const other = await signIn(`live-other-${Date.now()}@example.com`, path.join(root, "runtime-other"));
    const denied = await other.myAgent(slug).catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(MarketError);
    expect((denied as MarketError).status).toBe(404);

    // 价格只能填 0：付费没开，收下这个字段只会让作者以为能拿到钱
    const paid = await owner.updateInfo(slug, { priceCents: 990 }).catch((error: unknown) => error);
    expect((paid as MarketError).code).toBe("pay_disabled");
  });
});
