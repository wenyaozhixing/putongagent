/**
 * 「界面里不许有硬编码中文」这道闸门的**扫描器**。
 *
 * 为什么需要它：英文版不是一次翻译，是一个**下行**的过程——界面里现有 3017 处中文要一处一处迁进
 * `src/i18n/dict.zh.ts`。只要没有闸门，每天都会有新的中文字面量写回去，迁完那天就永远到不了。
 * 闸门的形状就是**按文件锁死计数**：每个文件"还剩多少处中文"写在 `i18n.lock.json` 里，
 * 迁走几处就把那个数字调低。**只降不升**，一眼能看出来的那种约束。
 *
 * 扫描规则：**只数"用户看得见的文本"**——
 *   - 去掉注释（`//`、`/* *\/`）后的代码是扫描面。中文出现在代码里只有两种可能：字符串字面量
 *     或 JSX 文本，两者都是要翻译的；
 *   - 注释里的中文随便写（这个仓库的注释就是中文的，那是资产不是债务）。
 *
 * 所以这里要一个**能分得清字符串和注释的字扫描器**，正则做不到：`"https://x"` 里的 `//`
 * 不是注释，`'` 在 JSX 文本里（`Don't`）也不是字符串起点。
 *
 * 单独成文件（不在 `src/` 下）的原因与其它测试同：它用 `node:fs`，UI 构建不该看见它。
 *
 * 重新生成锁：
 *
 *   node common/ui/i18n-guard.ts          # 打印各文件当前的计数
 *   node common/ui/i18n-guard.ts --write  # 把当前计数写回 i18n.lock.json（只在迁移时用）
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SRC = path.join(HERE, "src");
export const LOCK = path.join(HERE, "i18n.lock.json");

/**
 * 允许出现中文的文件（相对 `src/`）。
 *
 * 只有字典本身：它们就是中文的容器。`dict.en.ts` 也要开口子，因为它装的是**语言的原生名**
 * （语言开关里的「中文」不该写成 "Chinese"——用户找的是自己的语言，不是它的英文名）。
 * 加新条目要在这里开口子之前先问一句"这份文本为什么不进字典"——答案通常是"它不是给用户看的"，
 * 那就该在 `src/i18n/` 之外。
 */
export const ALLOW = new Set(["i18n/dict.zh.ts", "i18n/dict.en.ts"]);

/** 一段连续的中文算"一处"（与 `grep -oP '[\u4e00-\u9fff]+'` 的口径一致，方便人肉对数）。 */
const CJK = /[\u4e00-\u9fff]+/g;

/**
 * 把源码里的**注释去掉**，只留会被解析成字符串/JSX 文本的部分。
 *
 * 状态机而非正则，理由见文件头。模板字符串与插值用**栈**处理：`${` 压一层代码、配对的 `}` 弹回，
 * 所以 `` `a${b ? `c${d}` : ""}` `` 这种嵌套不会把后面的整段代码误当字符串（错了就会把注释当正文数，
 * 数字凭空变大、真实残留被淹没）。
 *
 * 正则字面量也要认（`/filename\*=UTF-8''([^;]+)/i` 这类）：里面的 `''` 会被单引号规则当成字符串起点，
 * 于是**后面的注释全被当正文数**——`api.ts` 就因此虚高过 13 处。判定沿用 JS 的老规矩：`/` 前面那个
 * 有意义的字符决定它是除法还是正则开头（`(,=:[!&|?{};` 之后、或行首，就是正则）。
 */
export function stripComments(code: string): string {
  let out = "";
  /** 栈：`template` = 在模板字符串里；`code` = 在代码里（`braces > 0` 表示在某个 `${}` 插值内部）。 */
  type Frame = { kind: "code"; braces: number } | { kind: "template" };
  const stack: Frame[] = [{ kind: "code", braces: 0 }];
  let mode: "code" | "line" | "block" | "single" | "double" | "regex" = "code";
  /** 正则里是否在 `[...]` 字符类内：那里面的 `/` 不结束正则（`/[/]/`）。 */
  let inClass = false;
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    const prev = i > 0 ? code[i - 1] : "";
    const frame = stack[stack.length - 1];
    if (frame.kind === "template") {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 2; continue; }
      if (ch === "`") { stack.pop(); i += 1; continue; }
      if (ch === "$" && next === "{") { out += next; stack.push({ kind: "code", braces: 1 }); i += 2; continue; }
      i += 1;
      continue;
    }
    if (mode === "line") {
      if (ch === "\n") { mode = "code"; out += ch; }
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (ch === "*" && next === "/") { mode = "code"; i += 2; continue; }
      i += 1;
      continue;
    }
    if (mode === "regex") {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 2; continue; }
      if (ch === "[") { inClass = true; i += 1; continue; }
      if (ch === "]") { inClass = false; i += 1; continue; }
      if (ch === "/" && !inClass) { mode = "code"; i += 1; continue; }
      i += 1;
      continue;
    }
    if (mode === "single" || mode === "double") {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 2; continue; }
      if ((mode === "single" && ch === "'") || (mode === "double" && ch === '"')) mode = "code";
      i += 1;
      continue;
    }
    // mode === "code"
    if (ch === "/" && (next === "/" || next === "*" || startsRegex(out))) {
      // `/` 三义：行注释、块注释、正则开头。第三种要按"前一个有意义的字符"判——见文件头。
      if (next === "/") { mode = "line"; i += 2; continue; }
      if (next === "*") { mode = "block"; i += 2; continue; }
      out += ch; mode = "regex"; inClass = false; i += 1; continue;
    }
    if (ch === "/" && next === "*") { mode = "block"; i += 2; continue; }
    if (ch === "`") { out += ch; stack.push({ kind: "template" }); i += 1; continue; }
    if (ch === '"') { out += ch; mode = "double"; i += 1; continue; }
    // 单引号只在"不是撇号"时才算字符串起点：`Don't` 里的 `'` 前后都是字母。
    if (ch === "'" && !/[\w]/.test(prev)) { out += ch; mode = "single"; i += 1; continue; }
    if (frame.braces > 0) {
      if (ch === "{") { frame.braces += 1; out += ch; i += 1; continue; }
      if (ch === "}") {
        frame.braces -= 1;
        if (frame.braces === 0) stack.pop();   // 插值的收尾 `}` 归父模板，不进扫描面
        else out += ch;
        i += 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * `/` 是正则开头还是除号：看前面最后一个有意义的字符。
 *
 * 用**白名单**而不是黑名单：只有前面是语法位置的字符（`(`、`=`、`,`、`:`、`!`、`&`、`|`、`?`、
 * `;`、`[`）或"什么都没有"时才当正则。黑名单（"值结尾就是除法"）会把 JSX 的 `< /…` 认成正则；
 * 而把 `}`、`{` 也算进去更糟——`sub={…} />` 里的自闭合斜杠会被当成正则开头，整段 JSX 连同注释
 * 一起被数进去（`views/settings.tsx` 因此一度虚高 165 处）。
 * 判错的代价是把除法当正则（漏报，扫描面变小），比把注释当正文数（虚高、真残留被淹没）好。
 */
function startsRegex(out: string): boolean {
  const before = out.replace(/\s+$/, "");
  if (!before) return true;
  if (/[(,=:[!&|?;]/.test(before[before.length - 1]!)) return true;
  // 关键字后面也可以直接跟正则：`return /^file:/i.test(...)`。少这一条时开头那个 `/` 会被当成除号，
  // 于是收尾那个 `/` 反倒被当成正则起点，一路吞到下一个 `/**` 才收手——把注释正文数进中文（2026-11-16 真事）。
  return /(?:^|[^\w$])(?:return|typeof|case|in|of|delete|void|yield|await|do|else|instanceof|new|throw)$/.test(before);
}

/** 某个源码里还剩多少处中文（去注释后计）。 */
export function countCjk(code: string): number {
  return stripComments(code).match(CJK)?.length ?? 0;
}

/** 扫一遍 `src/`，返回 `{ 相对路径: 处数 }`，**只含有中文的文件**。 */
export function scanTree(): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) { walk(full); continue; }
      if (!/\.(ts|tsx)$/.test(name)) continue;
      const rel = path.relative(SRC, full).split(path.sep).join("/");
      if (ALLOW.has(rel)) continue;
      const count = countCjk(readFileSync(full, "utf8"));
      if (count > 0) out[rel] = count;
    }
  };
  walk(SRC);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** 读锁。锁文件的形状就是 `scanTree()` 的结果，没有额外包装（少一层就少一处能说错话的地方）。 */
export function readLock(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(LOCK, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

export function totalOf(tree: Record<string, number>): number {
  return Object.values(tree).reduce((sum, n) => sum + n, 0);
}

// 直接跑（`node common/ui/i18n-guard.ts [--write]`）时是个小工具，不算逻辑。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tree = scanTree();
  const lock = readLock();
  const rows = Object.entries(tree).map(([file, count]) => {
    const was = lock[file];
    const mark = was === undefined ? "NEW" : count > was ? "UP  " : count < was ? "DOWN" : "    ";
    return `${mark} ${String(count).padStart(4)}  (锁 ${was ?? "-"})  ${file}`;
  });
  console.log(rows.join("\n"));
  console.log(`\n合计 ${totalOf(tree)} 处中文；锁里 ${Object.keys(lock).length} 个文件 / ${totalOf(lock)} 处。`);
  if (process.argv.includes("--write")) {
    writeFileSync(LOCK, `${JSON.stringify(tree, null, 2)}\n`, "utf8");
    console.log(`\n已写回 ${path.relative(process.cwd(), LOCK)}。`);
  }
}
