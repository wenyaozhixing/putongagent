import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACCEPTANCE_DOCS, LEGAL_DOCS, LEGAL_DOC_ORDER, defaultLegalLang, isLegalDocId, legalText, legalVersions } from "./src/legal";
import { acceptanceSummary, buildAcceptance, outdatedDocs, readAcceptance, writeAcceptance, type AcceptanceStore } from "./src/legal/acceptance";
import { formatRoute, parseRoute } from "./src/route";
import { ABOUT_ENTRIES, COMPANY_NAME, PRODUCT_NAME, PRODUCT_PITCH, PUBLIC_BASE_URL, SUPPORT_EMAIL, productName } from "./src/product-meta";

/**
 * 锁住「产品包装」那两层的硬约束：
 *
 * 1. **法务文本随包、带版本号、且版本号与内容绑定**。版本号是"用户同意了哪一版"的唯一依据；
 *    改了正文不升 `updated`，等于让用户对着旧条款点"同意"——这是合规问题，不是文案问题。
 *    所以内容摘要进 `legal.lock.json`，两边任何一边没跟着改，这个测试就红。
 * 2. **品牌 / 主体 / 邮箱 / 域名只有一处**（`product-meta.ts`）。品牌名还在冻结（Gate-T1），
 *    散落硬编码意味着定稿那天要满仓库找，必然漏。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "src");
const LOCK = path.join(HERE, "legal.lock.json");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe("随包法务文本", () => {
  it("四篇都在，中英都随包，且都能解析出标题 + 版本 + 正文", () => {
    expect(LEGAL_DOC_ORDER).toEqual(["terms", "privacy", "third-party", "export"]);
    for (const id of LEGAL_DOC_ORDER) {
      const doc = LEGAL_DOCS[id];
      expect(doc.title.length).toBeGreaterThan(0);
      // 版本号取 front matter 的 `updated`（日期）。没版本号等于没锁。
      expect(doc.version).toMatch(/^\d{4}-\d{2}-\d{2}$|^\d+(\.\d+)*$/);
      expect(doc.body.trim().length).toBeGreaterThan(200);
      // 英文用户点了同意却读不到能读的文本 = 没有条款。中英必须都在包里。
      const en = legalText(id, "en");
      expect(en.body.trim().length).toBeGreaterThan(200);
      expect(en.title).not.toBe(doc.title);
    }
  });

  // 出口限制必须写在**用户真正点头的那份文本里**。写在独立的 export 声明里不算：它不在
  // `ACCEPTANCE_DOCS` 中，用户同意的是 EULA / 隐私 / 第三方许可三份（全球分发尤其 EAR 场景）。
  it("EULA 正文含出口与制裁限制（中英都要），并与《出口合规声明》互指", () => {
    const zh = LEGAL_DOCS.terms.body;
    const en = legalText("terms", "en").body;
    expect(zh).toMatch(/制裁|禁运/);
    expect(zh).toMatch(/出口管制/);
    expect(zh).toContain("出口合规声明");
    expect(en).toMatch(/sanctioned|embargoed/);
    expect(en).toMatch(/export control/);
    expect(en).toContain("Export Compliance Statement");
  });

  it("同意基线是**语言无关**的版本号：中英同一版，切语言不让同意失效", () => {
    for (const id of LEGAL_DOC_ORDER) {
      expect(legalText(id, "en").version).toBe(LEGAL_DOCS[id].version);
    }
    // SSR / 非浏览器环境落到中文；浏览器里跟随系统语言（见 `defaultLegalLang`）。
    expect(defaultLegalLang()).toBe("zh");
  });

  it("首启要同意的三份是子集：出口合规随包但不拦路", () => {
    expect(ACCEPTANCE_DOCS).toEqual(["terms", "privacy", "third-party"]);
    for (const id of ACCEPTANCE_DOCS) expect(isLegalDocId(id)).toBe(true);
    // 首启门要拿版本号去比对，缺一个就是空字符串 == 永远"没同意"，会无限弹窗。
    const versions = legalVersions();
    expect(Object.keys(versions).sort()).toEqual([...ACCEPTANCE_DOCS].sort());
    for (const version of Object.values(versions)) expect(version.length).toBeGreaterThan(0);
  });

  it("正文摘要与 legal.lock.json 一致（中英任一改动都必须升版本）", () => {
    const lock = JSON.parse(readFileSync(LOCK, "utf8")) as Record<string, { version: string; sha256: string; en: { version: string; sha256: string } }>;
    const mismatch: string[] = [];
    const sha = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 16);
    for (const id of LEGAL_DOC_ORDER) {
      const doc = LEGAL_DOCS[id];
      const locked = lock[id];
      if (!locked) { mismatch.push(`${id}: 锁文件里没有这一份`); continue; }
      if (locked.version !== doc.version) mismatch.push(`${id}: 版本 ${doc.version} ≠ 锁定的 ${locked.version}`);
      if (locked.sha256 !== sha(doc.body)) mismatch.push(`${id}: 中文正文变了但 ${locked.version} 没变（sha ${sha(doc.body)} ≠ ${locked.sha256}）`);
      const en = legalText(id, "en");
      if (!locked.en) { mismatch.push(`${id}: 锁文件里没有英文那份`); continue; }
      if (locked.en.version !== en.version) mismatch.push(`${id}.en: 版本 ${en.version} ≠ 锁定的 ${locked.en.version}`);
      if (locked.en.sha256 !== sha(en.body)) mismatch.push(`${id}.en: 英文正文变了但 ${locked.en.version} 没变（sha ${sha(en.body)} ≠ ${locked.en.sha256}）`);
    }
    // 报错里直接给修复方式：改了正文就升 `updated` 再重算锁。
    expect(mismatch, `法务文本与锁不一致，改完文本请升 updated 后运行：\n  node common/scripts/legal-lock.mjs\n\n${mismatch.join("\n")}`).toEqual([]);
  });
});

describe("条款接受记录", () => {
  /** 只依赖 getItem/setItem 的内存 store：不需要 jsdom，也就不会把测试环境绑死。 */
  function memory(initial: Record<string, string> = {}): AcceptanceStore & { data: Record<string, string> } {
    const data = { ...initial };
    return { data, getItem: (key) => data[key] ?? null, setItem: (key, value) => { data[key] = value; } };
  }

  it("没记录 / 坏数据都算没同意过（宁可再问一次）", () => {
    expect(readAcceptance(memory())).toBeNull();
    expect(readAcceptance(memory({ legalAcceptedVersion: "不是 json" }))).toBeNull();
    expect(readAcceptance(memory({ legalAcceptedVersion: "[1,2]" }))).toBeNull();
    expect(readAcceptance(memory({ legalAcceptedVersion: "null" }))).toBeNull();
  });

  it("逐份比版本：只有改版过的那份会让同意失效", () => {
    const store = memory();
    const accepted = writeAcceptance(store);
    expect(outdatedDocs(accepted)).toEqual([]);
    // 伪造一份"当时同意的是旧版本"的记录：只有它该被重新问。
    const stale = { versions: { ...legalVersions(), privacy: "2000-01-01" }, acceptedAt: accepted.acceptedAt };
    expect(outdatedDocs(stale)).toEqual(["privacy"]);
    expect(outdatedDocs(null)).toEqual([...ACCEPTANCE_DOCS]);
  });

  it("缓存写的是版本号 + 时间，摘要按定稿说「已同意 3 份 · 时间」", () => {
    const store = memory();
    writeAcceptance(store);
    const raw = JSON.parse(store.data.legalAcceptedVersion!) as { versions: Record<string, string>; acceptedAt: string };
    expect(raw.versions).toEqual(legalVersions());
    expect(Number.isNaN(Date.parse(raw.acceptedAt))).toBe(false);
    // 服务端权威记录的形状与缓存一致（同一个 `LegalAcceptance`）。
    expect(buildAcceptance(new Date("2026-10-21T06:03:00.000Z")).versions).toEqual(legalVersions());
    expect(acceptanceSummary({ versions: legalVersions(), acceptedAt: "2026-10-21T06:03:00.000Z" })).toMatch(/^已同意 3 份 · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(acceptanceSummary(null)).toBe("未同意");
    // 没有 store 也不能崩（隐私模式下 localStorage 会抛）。
    expect(writeAcceptance(null).versions).toEqual(legalVersions());
    expect(readAcceptance(null)).toBeNull();
  });
});

describe("平台级页面路由", () => {
  it("关于 / 帮助 / 四篇法务 + 许可各有地址，且能原样转回去", () => {
    expect(parseRoute("#/about")).toEqual({ kind: "home", view: "about" });
    expect(parseRoute("#/help")).toEqual({ kind: "home", view: "help" });
    expect(parseRoute("#/legal/privacy")).toEqual({ kind: "home", view: "legal", doc: "privacy" });
    expect(parseRoute("#/legal/licenses")).toEqual({ kind: "home", view: "legal", doc: "licenses" });
    // 认不出的文档 id 落到 terms：白屏不如给条款。
    expect(parseRoute("#/legal/nope")).toEqual({ kind: "home", view: "legal", doc: "terms" });
    expect(parseRoute("#/legal")).toEqual({ kind: "home", view: "legal", doc: "terms" });
    for (const hash of ["#/about", "#/help", "#/legal/terms", "#/legal/licenses"]) {
      expect(formatRoute(parseRoute(hash))).toBe(hash);
    }
  });

  it("法务页不属于任何智能体（不借用 `#/a/<name>/...` 的语义）", () => {
    expect(parseRoute("#/legal/terms").kind).toBe("home");
  });
});

describe("品牌与联系方式的唯一出处", () => {
  const PRODUCT_META = path.join(SRC, "product-meta.ts");
  // 法务文本是**随包的原文**（与官网同源），里面的主体名/邮箱属于文本本身，不算硬编码。
  const ALLOWED = [PRODUCT_META, path.join(SRC, "legal")];

  it("UI 源码里除 product-meta.ts 外不再出现主体名 / 支持邮箱 / 主域", () => {
    const host = new URL(PUBLIC_BASE_URL).host;
    const offenders = walk(SRC)
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .filter((file) => !ALLOWED.some((allowed) => file === allowed || file.startsWith(`${allowed}${path.sep}`)))
      .filter((file) => {
        const text = readFileSync(file, "utf8");
        return text.includes(SUPPORT_EMAIL) || text.includes(COMPANY_NAME) || text.includes(host);
      })
      .map((file) => path.relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("7 个入口齐（帮助/文档/出口合规不进关于页），地址要么是应用内 hash 要么是完整 URL / mailto", () => {
    expect(ABOUT_ENTRIES.map((entry) => entry.id)).toEqual(["website", "changelog", "feedback", "terms", "privacy", "third-party", "licenses"]);
    // 官网 /docs/ 还是占位页：产品里不能出现"点进去是占位"的入口。
    expect(ABOUT_ENTRIES.map((entry) => entry.id)).not.toContain("docs");
    for (const entry of ABOUT_ENTRIES) {
      if (entry.kind === "internal") expect(entry.target.startsWith("#/")).toBe(true);
      else expect(entry.target).toMatch(/^(https:\/\/|mailto:)/);
      expect(entry.label.length).toBeGreaterThan(0);
    }
  });

  it("产品名只在这里定义（品牌冻结期的唯一开关）", () => {
    expect(PRODUCT_NAME).toBe("Proto-Agent");
    // 中文界面用中文名，英文界面仍是 Proto-Agent；两个值都只在这一个文件里写。
    expect(productName("zh")).toBe("扑通智能体");
    expect(productName("en")).toBe("Proto-Agent");
  });

  it("站点基址是今天能打开的那个域（无意中回落到 clientHold 的死域名就不可能过）", () => {
    expect(PUBLIC_BASE_URL).toBe("https://venyao.cn");
    expect(PUBLIC_BASE_URL).not.toContain("putongagent");
  });

  it("一句话定位三处共用同一常量（首启 / 关于 / 帮助不分叉）", () => {
    expect(PRODUCT_PITCH).toBe("免费的本地智能体平台：不用注册、不上传数据，智能体在真实任务里自己进化。");
  });
});
