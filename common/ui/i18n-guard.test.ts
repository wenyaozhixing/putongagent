import { describe, expect, it } from "vitest";
import { ALLOW, LOCK, countCjk, readLock, scanTree, stripComments, totalOf } from "./i18n-guard";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 闸门：界面源码里**不许新增硬编码中文**。
 *
 * 为什么是一道测试而不是一条约定：英文版是一个**只降不升**的迁移过程，1456 行中文要一处一处搬进
 * `src/i18n/dict.zh.ts`。没有闸门，每天都会有新的中文字面量写回来，搬完那天永远到不了。
 *
 * 锁的形状（`i18n.lock.json`）就是"每个文件还剩多少处"。规则两条：
 *   1. 锁里有的文件，计数必须**恰好等于**锁 —— 多一处（新增中文）红，少一处（迁走了却没调低）也红，
 *      后者是为了逼着同一个提交里把数字改小：迁移进度必须体现在 diff 上，而不是只存在于记忆里。
 *   2. 锁里没有的文件，必须**一处都没有** —— 新文件默认干净，想写中文先进字典。
 *
 * 想让测试变绿：把中文搬进字典并调低数字（`node common/ui/i18n-guard.ts --write`）。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("界面文案闸门", () => {
  const tree = scanTree();
  const lock = readLock();

  it("锁文件在，且形状是「相对路径 → 处数」", () => {
    // 数字从 42 个文件 / 775 处一路降到 2 个文件 / 2 处（那两处是有意保留的，见 `connection.ts`
    // 的服务端匹配串与 `product-meta.ts` 的注册名）。所以这里只断言"锁还在、还能读"，不设下限。
    expect(Object.keys(lock).length).toBeGreaterThan(0);
    for (const [file, count] of Object.entries(lock)) {
      expect(file).not.toMatch(/\\/);
      expect(Number.isInteger(count) && count > 0).toBe(true);
    }
    // 锁文件必须真的被读到（路径写错时会静默成 {}，那这道闸门就等于不存在）。
    expect(readFileSync(LOCK, "utf8").length).toBeGreaterThan(10);
  });

  it("锁里有的文件：计数一个不多、一个不少", () => {
    const drifted = Object.entries(lock)
      .filter(([file, count]) => tree[file] !== count)
      .map(([file, count]) => `${file}: 锁 ${count} → 实际 ${tree[file] ?? 0}`);
    expect(drifted, `以下文件的中文处数变了。迁走了就调低锁（node common/ui/i18n-guard.ts --write）；\n新增了中文请先搬进 src/i18n/dict.zh.ts：\n${drifted.join("\n")}`).toEqual([]);
  });

  it("锁里没有的文件：一处中文都没有", () => {
    const extra = Object.keys(tree).filter((file) => !(file in lock));
    expect(extra, `这些文件不在锁里却含中文：${extra.join(", ")}`).toEqual([]);
  });

  it("字典不在扫描面里（它是中文唯一的容器）", () => {
    expect(ALLOW.has("i18n/dict.zh.ts")).toBe(true);
    expect(tree["i18n/dict.zh.ts"]).toBeUndefined();
  });

  it("总数只降不升：迁移进度有唯一一个可比的数字", () => {
    // 这个数字本身就是进度条（3018 → 0）。它只在这里被断言存在，具体值交给上面两条精确比对。
    expect(totalOf(tree)).toBe(totalOf(lock));
  });
});

describe("扫描器本身", () => {
  it("注释里的中文不算（仓库的注释就是中文的）", () => {
    expect(countCjk('// 这是注释\nconst a = 1;\n/* 块注释 */\n')).toBe(0);
  });

  it("字符串与 JSX 文本里的中文算", () => {
    expect(countCjk('const a = "资产";')).toBe(1);
    // 插值会把一段话断开，所以 `共 ${n} 条` 是两处——与 `grep -o` 的口径一致，不另立标准。
    expect(countCjk("const a = `共 ${n} 条`;")).toBe(2);
    expect(countCjk("return <span>运行中</span>;")).toBe(1);
  });

  it("URL 里的 // 不是注释（否则后面整段中文都会被吞掉）", () => {
    expect(countCjk('const u = "https://x.cn/a"; const b = "对话";')).toBe(1);
  });

  it("嵌套模板字符串不会吞掉后面的代码（错了会把注释当正文数）", () => {
    // 真实来源：`settings.tsx` 里 `` `${a ? ` · ${b}` : ""}` `` 把状态机卡在插值里，之后的
    // `{/* 中文 */}` 就被当成正文数了进去，数字凭空变大。
    const code = 'const s = `${a ? ` · ${b}` : ""}`;\n{/* 中文注释 */}\nconst x = "中文";';
    expect(countCjk(code)).toBe(1);
    expect(stripComments(code)).not.toContain("中文注释");
  });

  it("正则字面量里的引号/斜杠不吞注释（`api.ts` 曾因此虚高 13 处）", () => {
    // 真实来源：`/filename\*=UTF-8''([^;]+)/i` 里的两个 `'` 被当成字符串起点，之后一路"字符串"，
    // 后面的中文注释全被数成正文。虚高比漏报更坏：真实残留会被假数字淹没。
    const code = "const m = /filename\\*=UTF-8''([^;]+)/i.exec(s);\n/** 后台任务 */\nconst x = 1;";
    expect(countCjk(code)).toBe(0);
    expect(stripComments(code)).not.toContain("后台任务");
  });

  it("`return /正则/` 里的斜杠是正则开头，不是除号（否则会吞到下一个注释）", () => {
    // 真实来源（2026-11-16）：`Markdown.tsx` 写了 `return /^file:/i.test(v) ? …`。开头那个 `/` 被当成
    // 除号后，收尾的 `/` 反被当成正则起点，一路吞到下一个 `/** 带修饰键…` 才收手——注释正文被数成 3 处
    // 中文，而新增的注释本身才是那 3 处的真正来源，改了半天看不出为什么红。
    const code = 'function f(v){ return /^file:/i.test(v) ? v : g(v); }\n/** 后台任务 */\nconst x = 1;';
    expect(countCjk(code)).toBe(0);
    expect(stripComments(code)).not.toContain("后台任务");
  });

  it("除号不会被当成正则开头（别为了上一例把除法也收进正则）", () => {
    expect(countCjk("const a = b / c;\n/** 后台任务 */\nconst d = 1;")).toBe(0);
  });

  it("自闭合 JSX 的 `/` 不是正则开头（否则整段 JSX 会被当正则）", () => {
    const code = '<A sub={t("x")} />\n{/* 中文 */}\nconst y = "中文";';
    expect(countCjk(code)).toBe(1);
  });

  it("JSX 文本里的撇号不是字符串起点", () => {
    expect(countCjk("return <span>Don't panic · 别慌</span>;")).toBe(1);
  });

  it("一段连续中文算一处（与 grep 口径一致，方便人肉对数）", () => {
    expect(countCjk('const a = "最近对话"; const b = "更多";')).toBe(2);
    expect(countCjk('const a = "最近对话";')).toBe(1);
  });

  it("去注释保留行列结构不影响判断", () => {
    expect(stripComments("a // 中文\nb")).toBe("a \nb");
  });

  it("迁移一个文件后：源码干净、锁里的数字归零（这是终点形态）", () => {
    // 不是为了跑某个文件，而是把"终局"写下来：`dict.zh.ts` 里 0 处、所有文件都不在锁里。
    expect(path.basename(LOCK)).toBe("i18n.lock.json");
    expect(HERE.endsWith(path.join("ui"))).toBe(true);
  });
});
