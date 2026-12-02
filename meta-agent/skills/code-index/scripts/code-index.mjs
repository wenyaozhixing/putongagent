#!/usr/bin/env node
/**
 * code-index —— 给任意（大）项目建一份「放在项目目录里」的内容索引，让「这段功能在哪」一次调用命中。
 *
 * 索引目录 <project>/.codeindex/ —— 机器部分可随时重建，语义部分（map.md / aliases.json）会 git 提交、越用越准：
 *   files.json   每文件：语言/LOC/符号/块(start-end)/token 列表/依赖(from import)/调用(calls)
 *   post.json    倒排表 token → "gcid:权重,..."（gcid = fileIdx<<12 | chunkIdx）
 *   graph.json   路由表 + 反向依赖（谁 import 谁）+ 测试文件表
 *   map.md       人/AI 积累的「需求 → 文件」，命中即顶到最前
 *   aliases.json 领域黑话 → 英文标识符
 *   .gitignore   除 map.md / aliases.json 外全部忽略
 *
 * 用法：
 *   node code-index.mjs init   [--root DIR] [--force]        # 首次建索引（幂等）
 *   node code-index.mjs build  [--root DIR] [--full]         # 全量/增量重建
 *   node code-index.mjs sync   [--root DIR]                  # 只补改动的文件
 *   node code-index.mjs find   "<一句需求>" [--root DIR] [--limit 6] [--in 路径] [--json] [--no-map]
 *   node code-index.mjs explain <符号|文件> [--root DIR]      # 定义 + 谁用 + 用了谁
 *   node code-index.mjs impact  <文件|符号> [--root DIR] [--depth 3]   # 改这里会波及谁
 *   node code-index.mjs routes  [子串] [--root DIR]          # 路由/端点表
 *   node code-index.mjs doctor  [--root DIR]                 # 新鲜度/缺口/规模体检
 *   node code-index.mjs teach  "<需求词>" "<文件>[:行]" ["说明"]  # = map-add + 立刻复测（越用越准的入口）
  node code-index.mjs map-add "<需求词>" "<文件>[:行]" ["说明"]
 *   node code-index.mjs alias-add "<中文词>" "en1,en2"
  node code-index.mjs probe  <相对路径> [行号]              # 看某块实际进了索引的词与权重（排查命中问题）
  node code-index.mjs check  [--root DIR]                  # 同 doctor，但索引过期时退出码 1（CI/hook 用）
  node code-index.mjs stats  [--root DIR]                  # doctor + 用法统计（问过什么、该教哪几条）
  node code-index.mjs hook   [--root DIR] [--file F] [--check]   # 往 AGENTS.md/CLAUDE.md 写「先查索引」的规矩
 *
 * 零依赖（Node 标准库 + 可选 git/rg）。查询前会自动检测改动并增量同步（CODEINDEX_NO_SYNC=1 可关）。
 * 使用记录落 .codeindex/usage.jsonl（不入库）；init 会顺手把「先查索引」的规矩写进 AGENTS.md。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const VERSION = 3;
const DIR = ".codeindex";
const F_FILES = "files.json";
const F_POST = "post.json";
const F_GRAPH = "graph.json";
const F_MAP = "map.md";
const F_ALIAS = "aliases.json";
const F_USAGE = "usage.jsonl";
const CHUNK_STRIDE = 4096;

let lastSync = null;

// ---------------------------------------------------------------- 文件种类

const LANG_OF = {
  ts: "ts", tsx: "ts", mts: "ts", cts: "ts", js: "js", jsx: "js", mjs: "js", cjs: "js",
  vue: "vue", svelte: "svelte", astro: "astro",
  py: "py", pyi: "py", go: "go", rs: "rs", java: "java", kt: "kt", kts: "kt", scala: "scala",
  rb: "rb", php: "php", cs: "cs", swift: "swift", m: "c", mm: "c", c: "c", h: "c", cc: "c", cpp: "c", hpp: "c", hh: "c",
  sh: "sh", bash: "sh", zsh: "sh", lua: "lua", dart: "dart", ex: "ex", exs: "ex", clj: "clj", hs: "hs",
  sql: "sql", proto: "proto", graphql: "graphql", gql: "graphql", tf: "tf",
  md: "md", mdx: "md", rst: "md", txt: "md",
  json: "data", yaml: "data", yml: "data", toml: "data", ini: "data", conf: "data", env: "data",
};
const CODE_LANGS = new Set(["ts", "js", "vue", "svelte", "astro", "py", "go", "rs", "java", "kt", "scala", "rb", "php", "cs", "swift", "c", "sh", "lua", "dart", "ex", "clj", "hs", "sql", "proto", "graphql", "tf"]);
const SKIP_DIR = /(^|\/)(node_modules|dist|build|out|release|coverage|\.git|\.cache|venv|\.venv|__pycache__|target|vendor|Pods|\.next|\.nuxt|\.svelte-kit|\.turbo|tmp|temp|\.codeindex)(\/|$)/i;
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum)(\.|$)/i;
const GEN_FILE = /\.(min|bundle|chunk)\.|\.generated\.|\.d\.ts$/i;
const TEST_FILE = /(^|\/)(__tests__|__mocks__|tests?|spec|e2e)\/|\.(test|spec)\.(ts|tsx|js|jsx|mjs|vue|py)$|(^|\/)test_[^/]+\.py$|_test\.go$/i;
const DOC_PATH = /(^|\/)(docs?|documentation)\//i;

const MAX_FILE_BYTES = 1_500_000;
const MAX_FILES = 60_000; // 兜底：误把家目录/全盘当项目时不至于卡死
const MAX_CHUNKS = 4096;
const MAX_TOKENS_PER_CHUNK = 140;
const MAX_CHUNK_LINES = 250;

/** 通用黑话 → 英文标识符（跨项目通用；项目词写进 .codeindex/aliases.json）。 */
const BUILTIN_ALIAS = {
  会话: ["session", "conversation", "chat"], 数据: ["data", "dataset", "store", "persist"], 目录: ["dir", "directory", "folder", "home", "path"], 搜索: ["search", "query", "filter"], 定时任务: ["schedule", "cron", "timer"],
  后台任务: ["job", "task", "background"], 工作流: ["workflow", "pipeline", "step"], 技能: ["skill"],
  记忆: ["memory", "remember"], 渠道: ["channel", "provider"], 运行时: ["runtime", "driver"],
  智能体: ["agent", "assistant", "bot"], 打包: ["release", "package", "build", "bundle"], 通知: ["notify", "notification", "alert"],
  登录: ["login", "auth", "signin"], 用户: ["user", "account", "profile"], 权限: ["permission", "auth", "role", "acl"],
  配置: ["config", "settings", "option"], 日志: ["log", "logger", "logging"], 测试: ["test", "spec"],
  错误: ["error", "exception", "failure"], 支付: ["pay", "payment", "checkout"], 订单: ["order", "purchase"],
  商品: ["product", "item", "goods"], 视频: ["video", "media", "stream"], 图片: ["image", "img", "photo"],
  缓存: ["cache", "memo"], 数据库: ["db", "database", "store", "repo", "model"], 路由: ["route", "router", "endpoint", "controller"],
  上传: ["upload"], 下载: ["download"], 消息: ["message", "msg", "event"], 客户: ["customer", "client"],
  设备: ["device"], 部署: ["deploy", "release"], 重启: ["restart", "relaunch"], 导出: ["export", "dump"],
  导入: ["import", "load"], 归档: ["archive"], 模板: ["template", "scaffold"], 审批: ["approval", "approve", "confirm"],
  报表: ["report", "dashboard"], 统计: ["stats", "statistics", "metric"], 菜单: ["menu", "nav"],
  表单: ["form", "input"], 列表: ["list", "table", "grid"], 详情: ["detail", "info"], 分页: ["page", "paging", "offset"],
  新增: ["create", "add", "new"], 删除: ["delete", "remove", "destroy"], 修改: ["update", "edit", "patch"],
  校验: ["validate", "validator", "check"], 回调: ["callback", "hook", "resume"], 轮询: ["poll", "wait", "watch"],
  推送: ["push", "send", "publish"], 金额: ["amount", "price", "money"], 退款: ["refund"],
  库存: ["stock", "inventory"], 录音: ["record", "audio"], 外呼: ["call", "dial"],
  设置: ["setting", "config"], 安装: ["install", "setup"], 启动: ["start", "boot", "init"],
  状态: ["status", "state"], 健康: ["health", "ping"], 心跳: ["heartbeat", "keepalive"],
  重试: ["retry", "backoff"], 超时: ["timeout", "deadline"], 队列: ["queue", "worker"],
  多语言: ["i18n", "locale", "translation"], 文案: ["i18n", "dict", "copy", "label", "text"],
  表格: ["table", "grid", "list"], 弹窗: ["modal", "dialog", "popup"], 按钮: ["button", "btn"],
  搜索框: ["search", "input", "filter"], 快捷键: ["shortcut", "keybind", "hotkey"],
  注入: ["inject", "prompt", "context"], 上下文: ["context", "prompt"], 拼接: ["build", "assemble", "compose"],
  改名: ["rename", "alias", "update"], 接口: ["api", "endpoint", "route", "interface"],
  装配: ["assemble", "wire", "mount", "register", "bootstrap", "setup"], 派活: ["dispatch", "peer", "delegate", "task"],
  入口: ["entry", "main", "bootstrap"], 依赖: ["depend", "import", "require", "package"],
  引用: ["reference", "ref", "use"], 字段: ["field", "column", "property"], 参数: ["param", "arg", "option"],
  返回值: ["result", "return", "output"], 鉴权: ["auth", "token", "verify"], 令牌: ["token", "key", "secret"],
  锁: ["lock", "mutex", "semaphore"], 进程: ["process", "pid", "spawn"], 端口: ["port", "listen"],
  信号: ["signal", "event", "emit"], 关闭: ["close", "shutdown", "dispose"],
  文件: ["file", "path"], 注释: ["comment", "doc"], 文档: ["doc", "docstring", "readme"],
  报错: ["error", "throw", "fail"], 异常: ["exception", "error"], 堆栈: ["stack", "trace", "backtrace"],
  性能: ["performance", "perf", "bench", "latency"], 并发: ["concurrent", "async", "parallel", "pool"],
  事件: ["event", "emit", "listen", "subscribe"], 存储: ["store", "storage", "save", "persist"],
  读取: ["read", "load", "get", "fetch"], 查询: ["query", "search", "select", "find"],
  首页: ["home", "index", "landing"], 详情页: ["detail", "page"],
  连接: ["connection", "connect", "link", "client"], 轮次: ["turn", "round", "iteration"], 收件箱: ["inbox", "mailbox"],
  资产: ["asset", "resource"], 附件: ["attachment", "file", "upload"], 适配器: ["adapter", "driver", "provider"],
  协议: ["protocol", "contract", "spec"], 桌面: ["desktop", "app", "client"], 更新: ["update", "upgrade", "refresh"], 判定: ["gate", "judge", "condition", "decide", "criteria"],
  开关: ["toggle", "switch", "enable", "flag"], 表单校验: ["validate", "validation", "rule"],
  截断: ["truncate", "limit", "slice"], 分片: ["chunk", "shard", "segment", "piece"],
  摘要: ["summary", "digest", "brief"], 标题: ["title", "heading"], 描述: ["description", "desc", "about"],
  版本: ["version", "revision", "release"], 补丁: ["patch", "fix"], 合并: ["merge", "combine", "join"],
  队列消费: ["consumer", "worker", "workerpool"], 重放: ["replay", "retry"], 回滚: ["rollback", "revert", "undo"]
};

const STOP = new Set(`the and for not but you all any can are was were will with this that from have has had its it's our your their they them then than there here what when where which who why how
const let var function return export default import require class extends implements interface type enum struct pub fn func def self this new void true false null undefined none nil async await try catch finally throw throws if else elif for while do switch case break continue in of as is to via using namespace package module echo print console log
str int float bool boolean string number any object tuple unknown never
has is a an on at by or of`.split(/\s+/).filter(Boolean));

// ---------------------------------------------------------------- 小工具

const CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_RUN = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
/** 读文本：UTF-8 优先；非法字节回退 GBK（国内老项目源码大量是 GBK/GB18030），再退 latin1，绝不丢弃文件。 */
const readIf = (p) => {
  let buf;
  try { buf = fs.readFileSync(p); } catch { return ""; }
  if (buf.includes(0)) return ""; // 二进制
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { /* 不是 UTF-8 */ }
  for (const enc of ["gb18030", "big5", "latin1"]) {
    try { return new TextDecoder(enc).decode(buf); } catch { /* 该编码不可用 */ }
  }
  return buf.toString("latin1");
};
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v));
const safeParse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const extOf = (p) => { const b = p.split("/").pop(); return b.includes(".") ? b.split(".").pop().toLowerCase() : ""; };
const langOf = (p) => LANG_OF[extOf(p)] ?? null;
const now = () => new Date().toISOString();

/** 标识符/路径 → 词（驼峰、下划线、点、斜杠都拆开） */
function words(s) {
  const out = [];
  // 数字后面跟大写不拆（A2A、S3、H264 是完整标识符）；只在「小写→大写」或「数字→Abc」处拆驼峰
  for (const piece of String(s)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([0-9])([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/)) {
    if (piece.length >= 2 && piece.length <= 40) out.push(piece);
  }
  return out;
}

/** 匹配用的归一化：小写 + 去空白（中文问法里空格只是断词噪声，不能参与子串比较） */
const norm = (s) => String(s).toLowerCase().replace(/\s+/g, "");

function stripNoise(q) {
  return String(q)
    .replace(/(在哪里|在哪儿|在哪个文件|在哪几个文件|是哪几个文件|在哪个目录|怎么实现|怎么做的|如何实现|怎么处理|干啥的|是什么|做什么|的实现|的代码|代码|的逻辑|逻辑|的功能|功能|的组件|的接口|接口|页面|部分|这块|那块|这个|那个|一下|帮我|请问|看看|需要|应该|可以|我该改哪|改哪里)/g, " ")
    .replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- CLI

const argv = process.argv.slice(2);
const KNOWN = new Set(["init", "build", "sync", "find", "search", "brief", "plan", "explain", "impact", "routes", "doctor", "check", "stats", "map-add", "alias-add", "probe", "teach", "hook", "help"]);
const first = argv.find((a) => !a.startsWith("--"));
const cmd = KNOWN.has(first) ? first : "find";
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const WITH_VALUE = new Set(["--root", "--limit", "--in", "--depth", "--cases", "--top", "--max", "--file", "--p", "--probe", "--q", "--ctx"]);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
}
const positional = (() => {
  const out = [];
  const start = argv.indexOf(cmd) + 1;
  for (let i = Math.max(start, 0); i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) { if (WITH_VALUE.has(a)) i += 1; continue; }
    out.push(a);
  }
  return out;
})();

function findRoot(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.CODEINDEX_ROOT) return path.resolve(process.env.CODEINDEX_ROOT);
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, DIR))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return process.cwd();
}

const root = findRoot(flag("--root"));
const idxDir = path.join(root, DIR);
const limit = Math.max(1, Number(flag("--limit", "6")) || 6);
const asJson = flags.has("--json");
const useMap = !flags.has("--no-map");
const noSync = flags.has("--no-sync") || process.env.CODEINDEX_NO_SYNC === "1";

if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error(`项目根不存在: ${root}`);
  process.exit(64);
}

// ---------------------------------------------------------------- 文件清单

function gitFiles() {
  const r = spawnSync("git", ["-C", root, "ls-files", "-z", "-co", "--exclude-standard", "--", "."], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, ""));
}

function walkFiles() {
  const out = [];
  const walk = (rel) => {
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP_DIR.test(next) || SKIP_FILE.test(next)) continue;
      if (out.length >= MAX_FILES) { console.error(`文件数超过 ${MAX_FILES}，已截断——请用 --root 指到子目录或加 .codeignore`); break; }
      if (e.isDirectory()) walk(next);
      else if (e.isFile()) out.push(next);
    }
  };
  walk("");
  return out;
}

/** 当前文件清单（含 size/mtime），只保留会被索引的种类。 */
function collect() {
  const list = gitFiles() ?? walkFiles();
  const out = [];
  for (const rel of list) {
    if (SKIP_DIR.test(rel) || SKIP_FILE.test(rel) || GEN_FILE.test(rel)) continue;
    const lang = langOf(rel);
    if (!lang) continue;
    let st;
    try { st = fs.statSync(path.join(root, rel)); } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE_BYTES || st.size === 0) continue;
    out.push({ p: rel, lang, size: st.size, mtime: Math.round(st.mtimeMs) });
  }
  return out;
}

const headCommit = () => {
  const r = spawnSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
};

// ---------------------------------------------------------------- 抽取

/** 结构声明：函数/类/接口/类型/struct/fn/def…（按语言通用词表，宁多勿漏） */
const DEF_RE = /(^|[^\w$.])((?:(?:export|default|declare|abstract|async|public|private|protected|internal|static|final|readonly|override|open|unsafe|pub|sealed|data|inline|extern|local)\s+)*)(function\*?|class|interface|namespace|module|enum|struct|trait|impl|protocol|record|actor|object|type|def|defp|defn|defmodule|fn|func)\s+([A-Za-z_$][\w$]{1,60})/g;
const ARROW_RE = /(^|[^\w$])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]{1,60})\s*(?::[^=\n]{0,100})?=\s*(?:async\s*)?(?:function\b|\([^)\n]{0,160}\)\s*(?::[^=\n]{0,80})?=>|[A-Za-z_$][\w$]*\s*=>)/gm;
const MD_HEAD_RE = /^(#{1,6})\s+(.{2,140})$/gm;

/**
 * 语言专属成员声明：DEF_RE 的「关键字+名字」形态覆盖不到 Java/C#/Scala 的「修饰符+返回类型+方法」、
 * Kotlin 的 fun、Go 的方法接收者、C/C++ 的定义式函数。缺了它们，这些项目只能定位到 class 行，到不了方法。
 */
const CTRL_NAMES = /^(if|for|while|switch|catch|return|new|typeof|sizeof|else|do|try|with|await|yield|print|range|len|str|int|super|self|using|lock|foreach|throw|when|assert|case|match)$/;
const MODS = "(?:public|private|protected|internal|static|final|abstract|synchronized|native|default|sealed|virtual|override|async|extern|unsafe|partial|readonly|const|open|suspend|inline|operator|infix|tailrec|external|vararg|lateinit|get|set)";
const JAVA_METHOD_RE = new RegExp(
  "^[ \\t]*(?:" + MODS + "\\s+|@[\\w.]+(?:\\([^)\\n]*\\))?\\s*|\\[[\\w.]+(?:\\([^)\\n]*\\))?\\]\\s*)*" +
  "((?:[\\w$<>\\[\\].,?]+)\\s+)?([A-Za-z_$][\\w$]{1,60})\\s*(?:<[^>\\n]{0,60}>)?" +
  "\\((?:[^()\\n]|\\([^()\\n]*\\)){0,300}\\)\\s*(?:const\\s*)?" +
  "(?::\\s*[\\w<>\\[\\]?.,\\s|]{1,60})?\\s*(?:throws\\s+[\\w,.\\s]{1,80})?\\s*(?:\\{.*)?$",
  "gm",
);
const KT_FUN_RE = new RegExp("^[ \\t]*(?:" + MODS + "\\s+)*fun\\s+(?:<[^>\\n]{0,40}>\\s*)?(?:[\\w.<>]+\\.)?([A-Za-z_]\\w*)\\s*\\(", "gm");
const GO_METHOD_RE = /^[ \t]*func[ \t]+\([^)\n]*?([A-Za-z_]\w*)[ \t]*\)[ \t]*([A-Za-z_]\w*)/gm;
const C_FUNC_RE = /^[ \t]{0,4}(?!#)(?:(?:static|inline|extern|const|unsigned|signed|struct|enum|union|volatile|register|virtual|explicit|constexpr|friend|typename|class)\s+)*(?:[A-Za-z_][\w:<>,\[\]\s*&]*?\s+)?\*?\s*([A-Za-z_]\w*)\s*\((?:[^;{}()]|\([^;{}()]*\)){0,300}\)\s*(?:const\s*)?\{/gm;
// TS/JS 类方法（`async forkFromRoot(...)` 这种以前完全抽不到，只能落到 class 行）：
// 要求「缩进 + 名字(参数) 可选返回类型 + 行尾 {」，控制关键字另由 CTRL_NAMES 挡掉
const JS_METHOD_RE = /^[ \t]{2,}(?:(?:public|private|protected|static|async|readonly|override|abstract|declare|get|set)\s+)*([A-Za-z_$][\w$]{1,60})\s*(?:<[^>\n]{0,40}>)?\((?:[^()\n]|\([^()\n]*\)){0,200}\)\s*(?::\s*[^{;=\n]{1,120})?\{\s*$/gm;
const LANGSYM_RES = {
  java: [[JAVA_METHOD_RE, 2]], cs: [[JAVA_METHOD_RE, 2]], scala: [[JAVA_METHOD_RE, 2], [KT_FUN_RE, 1]],
  kt: [[KT_FUN_RE, 1]], go: [[GO_METHOD_RE, 2]], c: [[C_FUNC_RE, 1]],
  ts: [[JS_METHOD_RE, 1]], js: [[JS_METHOD_RE, 1]], vue: [[JS_METHOD_RE, 1]], svelte: [[JS_METHOD_RE, 1]], astro: [[JS_METHOD_RE, 1]],
};

/** 语言专属成员 → [{name, line}]（行号按 1 起） */
function langSymbols(text, lang) {
  const res = LANGSYM_RES[lang];
  if (!res) return [];
  const out = [];
  for (const [re, idx] of res) {
    for (const m of text.matchAll(re)) {
      const name = m[idx];
      if (!name || CTRL_NAMES.test(name)) continue;
      out.push({ name, line: text.slice(0, m.index).split("\n").length });
    }
  }
  return out;
}
const ROUTE_RES = [
  /\.(get|post|put|patch|delete|del|options|head|all|use|route|add_route|include_router)\s*\(\s*['"`]([^'"`\s]{1,160})['"`]/g,
  /@(get|post|put|patch|delete|requestmapping|getmapping|postmapping|putmapping|deletemapping|route|app\.route)\s*\(\s*['"`]([^'"`\s]{1,160})['"`]/gi,
  /(?:path|re_path|url|route|HandleFunc|Handle)\s*\(\s*[rubf]?['"]([^'"]{1,160})['"]/g,
  /['"`](\/(?:api|v[0-9]|internal|admin|webhooks?)\/[^'"`\s]{0,140})['"`]/g,
];
const IMPORT_RES = [
  /\bfrom\s+['"]([^'"]{1,160})['"]/g,
  /\brequire\s*\(\s*['"]([^'"]{1,160})['"]\s*\)/g,
  /(^|\n)\s*import\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]{1,160})['"]/g,
  /(^|\n)\s*from\s+([\w.]{2,120})\s+import\b/g,
  /(^|\n)\s*import\s+([\w.]{2,120})\s*(?:\n|$)/g,
  /(^|\n)\s*use\s+([\w:]{2,120})/g,
  /(^|\n)\s*#include\s*[<"]([^>"]{1,160})[>"]/g,
];
const IDENT_RE = /\b[A-Za-z_$][\w$]{2,40}\b/g;
const CALL_RE = /\b([A-Za-z_$][\w$]{2,60})\s*\(/g;
const STR_RE = /["'`]([^"'`\n]{2,300})["'`]/g;
const COMMENT_RE = /(?:\/\/+|#+|<!--|\*|--)\s*([^\n]{2,240})/g;

/** 一段代码 → chunk 边界 [{s,e,name,kind}] */
function segments(text, lang) {
  const lines = text.split("\n");
  const starts = [];
  if (lang === "md") {
    for (const m of text.matchAll(MD_HEAD_RE)) {
      const line = text.slice(0, m.index).split("\n").length;
      starts.push({ line, name: m[2].replace(/[#*`]/g, "").trim().slice(0, 80), kind: "section" });
    }
  } else {
    for (const m of text.matchAll(DEF_RE)) {
      const kw = m[3];
      const name = m[4];
      if (/^(if|for|while|switch|catch|return|new|typeof|sizeof|else|do|try|with|await|yield|print|range|len|str|int|super|self)$/.test(name)) continue;
      const line = text.slice(0, m.index + m[1].length).split("\n").length;
      const kind = /^(def|defp|defn|defmodule|fn|func)$/.test(kw) ? "fn" : /^(class|struct|trait|impl|interface|protocol|record|actor|object|enum|type)$/.test(kw) ? "type" : "decl";
      starts.push({ line, name, kind });
    }
    for (const m of text.matchAll(ARROW_RE)) {
      const line = text.slice(0, m.index + m[1].length).split("\n").length;
      starts.push({ line, name: m[2], kind: "fn" });
    }
    for (const s of langSymbols(text, lang)) starts.push({ line: s.line, name: s.name, kind: "fn" });
  }
  const uniq = new Map();
  // 同行多个候选时留更像真声明的那个："static int order_total(...)" 既被 DEF_RE 当成 `struct order`，
  // 也被 C 专属正则抽成 order_total —— 后者才是调用者真正要跳的符号。
  const rankOf = (k) => (k === "fn" ? 3 : k === "type" ? 2 : k === "decl" ? 1 : 0);
  for (const s of starts) {
    const cur = uniq.get(s.line);
    if (!cur) uniq.set(s.line, s);
    else if (cur.kind !== "section" && rankOf(s.kind) > rankOf(cur.kind)) uniq.set(s.line, s);
  }
  const ordered = [...uniq.values()].sort((a, b) => a.line - b.line);
  // 首个符号之前的内容（表驱动的字典、常量大表）不能丢：补一个头部块
  if (ordered.length && ordered[0].line > 1) ordered.unshift({ line: 1, name: "", kind: "file" });
  const out = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const start = ordered[i].line;
    const regionEnd = Math.min(i + 1 < ordered.length ? ordered[i + 1].line - 1 : lines.length, lines.length);
    if (regionEnd < start) continue;
    // 长块切片保证「整份文件都被覆盖」——大文件（字典、宽组件）否则有大半内容进不了索引
    let cur = start;
    for (;;) {
      const e = Math.min(regionEnd, cur + MAX_CHUNK_LINES - 1);
      out.push({ s: cur, e, name: cur === start ? ordered[i].name : `${ordered[i].name}…`, kind: ordered[i].kind });
      if (e >= regionEnd || out.length >= MAX_CHUNKS) break;
      if (regionEnd - e < 40) { out.push({ s: e + 1, e: regionEnd, name: `${ordered[i].name}…`, kind: ordered[i].kind }); break; }
      cur = e - 19;
    }
    if (out.length >= MAX_CHUNKS) break;
  }
  if (!out.length) out.push({ s: 1, e: Math.min(lines.length, 60), name: "", kind: "file" });
  return out;
}

function pushTokens(bag, tok, w) {
  if (!tok || tok.length < 2 || tok.length > 40 || STOP.has(tok)) return;
  const cur = bag.get(tok);
  if (cur === undefined || cur < w) bag.set(tok, w);
}

/** 一个文件 → 索引条目（不落盘，交给 build/sync 写） */
function analyze(rel, text, meta, locales = {}) {
  const lang = meta.lang;
  const lines = text.split("\n");
  const chunks = segments(text, lang);
  const syms = [];
  const routes = [];
  const imports = [];
  const calls = new Set();

  if (CODE_LANGS.has(lang) || lang === "md") {
    for (const m of text.matchAll(DEF_RE)) {
      const name = m[4];
      if (/^(if|for|while|switch|catch|return|new|typeof|sizeof|else|do|try|with|await|yield|print|range|len|str|int|super|self)$/.test(name)) continue;
      const line = text.slice(0, m.index + m[1].length).split("\n").length;
      syms.push([name, line]);
    }
    for (const m of text.matchAll(ARROW_RE)) syms.push([m[2], text.slice(0, m.index + m[1].length).split("\n").length]);
    for (const s of langSymbols(text, lang)) syms.push([s.name, s.line]);
    for (const re of ROUTE_RES) {
      for (const m of text.matchAll(re)) {
        const p = m[2] ?? m[1];
        if (!p || !(p.startsWith("/") || p.includes("/"))) continue;
        routes.push({ m: (m[1] ?? "").replace(/^@/, "").toLowerCase(), path: p, line: text.slice(0, m.index).split("\n").length });
      }
    }
    for (const re of IMPORT_RES) for (const m of text.matchAll(re)) { const v = m[2] ?? m[1]; if (v) imports.push(v); }
    for (const m of text.matchAll(CALL_RE)) calls.add(m[1]);
  }

  // 每个 chunk 的 token 袋：符号名 3 > 路径 1.8 > 标识符 1 > 字符串/注释(含中文) 1.2
  const pathWords = new Set([...words(rel)]);
  const bags = chunks.map((c) => {
    const bag = new Map();
    const body = lines.slice(c.s - 1, c.e).join("\n");
    for (const w of words(c.name)) pushTokens(bag, w, 3);
    if (c.name) pushTokens(bag, c.name.toLowerCase(), 2.6);
    for (const w of pathWords) pushTokens(bag, w, 1.8);
    for (const w of words(rel.split("/").pop().replace(/\.[^.]+$/, ""))) pushTokens(bag, w, 2.4);
    for (const m of body.matchAll(IDENT_RE)) { const w = m[0].toLowerCase(); pushTokens(bag, w, 1); for (const p of words(w)) pushTokens(bag, p, 0.8); }
    for (const m of body.matchAll(STR_RE)) {
      addText(bag, m[1]);
      const hit = locales[m[1]];
      if (hit && hit[0]) addText(bag, hit[0], 1.15);
    }
    for (const m of body.matchAll(COMMENT_RE)) addText(bag, m[1]);
    for (const r of routes) if (r.line >= c.s && r.line <= c.e) { for (const w of words(r.path)) pushTokens(bag, w, 1.4); pushTokens(bag, r.path.toLowerCase(), 1.6); }
    return trimBag(bag);
  });

  return {
    p: rel, lang, size: meta.size, mtime: meta.mtime, loc: lines.length,
    syms: dedupSym(syms).slice(0, 400),
    deps: [...new Set(imports)].slice(0, 120),
    calls: [...calls].slice(0, 200),
    routes: routes.slice(0, 60),
    chunks, toks: bags,
  };
}

function addText(bag, s, base = 1.2) {
  if (!s) return;
  for (const w of words(s)) pushTokens(bag, w, base);
  if (!CJK.test(s)) return;
  let n = 0;
  for (const run of s.match(CJK_RUN) ?? []) {
    const t = run.slice(0, 24);
    pushTokens(bag, t, base + 0.3);
    for (let i = 0; i + 2 <= t.length && n < 60; i += 1, n += 1) pushTokens(bag, t.slice(i, i + 2), base * 0.8);
    for (let i = 0; i + 3 <= t.length && n < 80; i += 1, n += 1) pushTokens(bag, t.slice(i, i + 3), base * 0.7);
    if (n >= 60) break;
  }
}

/**
 * 词袋裁剪：中文词数量天然爆炸（每个文案都吐出十几个 bigram/trigram），
 * 一刀切按权重截断会把英文标识符挤出去——所以两类分开配额，标识符优先。
 */
function trimBag(bag) {
  if (bag.size <= MAX_TOKENS_PER_CHUNK) return bag;
  const cjk = [];
  const ascii = [];
  for (const e of bag) (CJK.test(e[0]) ? cjk : ascii).push(e);
  ascii.sort((a, b) => b[1] - a[1]);
  cjk.sort((a, b) => b[1] - a[1]);
  const keepCjk = Math.min(cjk.length, Math.max(30, MAX_TOKENS_PER_CHUNK - ascii.length));
  return new Map([...ascii.slice(0, MAX_TOKENS_PER_CHUNK), ...cjk.slice(0, keepCjk)]);
}

function dedupSym(syms) {
  const seen = new Map();
  for (const [n, l] of syms) if (!seen.has(n)) seen.set(n, l);
  return [...seen.entries()].map(([n, l]) => [n, l]);
}

// ---------------------------------------------------------------- 索引读写

let cache = { files: null, post: null, graph: null };
function loadFiles() { if (!cache.files) cache.files = safeParse(readIf(path.join(idxDir, F_FILES))); return cache.files; }
function loadPost() { if (!cache.post) cache.post = safeParse(readIf(path.join(idxDir, F_POST))) ?? {}; return cache.post; }
function loadGraph() { if (!cache.graph) cache.graph = safeParse(readIf(path.join(idxDir, F_GRAPH))) ?? { routes: [], importers: {}, tests: [] }; return cache.graph; }
function saveIndex(files, post, graph) {
  cache = { files: null, post: null, graph: null };
  fs.mkdirSync(idxDir, { recursive: true });
  writeJson(path.join(idxDir, F_FILES), files);
  writeJson(path.join(idxDir, F_POST), post);
  writeJson(path.join(idxDir, F_GRAPH), graph);
}
const gcid = (fi, ci) => (fi << 12) | ci;
const fileOfG = (g) => g >> 12;
const chunkOfG = (g) => g & 0xfff;

/** 追加一个文件的所有 posting；返回写入的 chunk 数 */
function addPostings(post, fi, entry, maxDf) {
  entry.chunks.forEach((c, ci) => {
    const bag = entry.toks[ci];
    if (!bag) return;
    for (const [tok, w] of bag) {
      const key = tok;
      if (w < 0.9) continue;
      const cur = post[key];
      const item = `${gcid(fi, ci)}:${w}`;
      post[key] = cur ? `${cur},${item}` : item;
    }
  });
  return entry.chunks.length;
}

function stripFilePostings(post, fi) {
  for (const k of Object.keys(post)) {
    const raw = post[k];
    if (!raw) { delete post[k]; continue; }
    const parts = raw.split(",");
    const kept = parts.filter((x) => (Number(x.split(":")[0]) >> 12) !== fi);
    if (kept.length === parts.length) continue;
    if (!kept.length) delete post[k];
    else post[k] = kept.join(",");
  }
}

function buildGraph(files) {
  const live = [];
  files.forEach((e, i) => { if (e) live.push([i, e]); });

  // 模块名 → 文件序号，用于 import 解析
  const modules = new Map();
  for (const [i, e] of live) {
    const k = e.p.replace(/\.[^.\/]+$/, "");
    modules.set(k, i);
    if (k.endsWith("/index") || k.endsWith("/__init__") || k.endsWith("/mod")) modules.set(k.replace(/\/(index|__init__|mod)$/, ""), i);
    modules.set(e.p, i);
  }
  const byBase = new Map();
  for (const [k, i] of modules) {
    const b = k.split("/").pop();
    if (!byBase.has(b)) byBase.set(b, i);
  }
  const resolve = (fromFile, spec) => {
    if (!spec) return -1;
    let s = spec.replace(/\.(js|jsx|ts|tsx|mjs|cjs|vue|svelte)$/, "").replace(/[?#].*$/, "");
    if (s.startsWith(".")) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), s));
      for (const cand of [base, `${base}/index`, `${base}/__init__`, `${base}/mod`]) if (modules.has(cand)) return modules.get(cand);
      return -1;
    }
    if (s.includes("::")) s = s.split("::").join("/");
    s = s.replace(/^(crate|self|super)::/, "").replace(/\./g, "/");
    if (modules.has(s)) return modules.get(s);
    const suffix = `/${s}`;
    for (const [k, i] of modules) if (k.endsWith(suffix)) return i;
    const base = s.split("/").pop();
    if (byBase.has(base)) return byBase.get(base);
    return -1;
  };

  const importers = {};
  const routes = [];
  const tests = [];
  const symbolFiles = new Map(); // 小写符号名 → [fileIdx]
  for (const [i, e] of live) for (const [n] of e.syms) {
    const k = n.toLowerCase();
    if (!symbolFiles.has(k)) symbolFiles.set(k, []);
    const arr = symbolFiles.get(k);
    if (arr.length < 40 && arr[arr.length - 1] !== i) arr.push(i);
  }

  for (const [i, e] of live) {
    const deps = new Set();
    for (const spec of e.deps) { const t = resolve(e.p, spec); if (t >= 0 && t !== i) deps.add(t); }
    // 调用关系：本文件调用了别的文件里定义的符号 → 也算依赖（比 import 更能反映真实耦合）
    const called = new Set();
    for (const name of e.calls) {
      const defs = symbolFiles.get(name.toLowerCase());
      if (!defs || defs.length > 6) continue;
      for (const d of defs) if (d !== i) { deps.add(d); called.add(d); }
    }
    e.refs = [...deps];
    for (const d of deps) (importers[d] ??= []).push(i);
    for (const r of e.routes) routes.push({ p: e.p, i, m: r.m, path: r.path, line: r.line });
    if (TEST_FILE.test(e.p)) tests.push(i);
  }
  for (const k of Object.keys(importers)) importers[k] = [...new Set(importers[k])];
  return { routes, importers, tests, symbolFiles };
}

/** 文案表：key → 中文。把「中文提问 → key → 用到 key 的组件」这条链路打通（任意 i18n 项目通用）。 */
const LOCALE_PATH = /(i18n|locale|locales|lang|messages|translations?|dict|strings|labels)/i;
function collectLocales(rels) {
  const out = Object.create(null);
  let n = 0;
  for (const rel of rels) {
    if (!LOCALE_PATH.test(rel) || !/\.(json|ts|js|mjs|cjs|py|po|yaml|yml|php|properties|resx|xml)$/i.test(rel)) continue;
    const text = readIf(path.join(root, rel));
    if (!text || text.length > MAX_FILE_BYTES) continue;
    for (const m of text.matchAll(/["']([A-Za-z][\w.\-]{1,80})["']\s*:\s*["']([^"'\n]{1,240})["']/g)) {
      const key = m[1]; const val = m[2];
      const slot = out[key] ?? (out[key] = ["", ""]);
      if (CJK.test(val)) { if (!slot[0]) slot[0] = val; }
      else if (val.length >= 2 && val.length <= 80 && !slot[1]) slot[1] = val;
      if (++n > 30000) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------- build / sync

function freshIndex() { return { v: VERSION, builtAt: now(), root, head: headCommit(), total: 0, files: [] }; }
function liveCount(files) { let n = 0; files.forEach((e) => { if (e) n += 1; }); return n; }
function chunkCount(files) { let n = 0; files.forEach((e) => { if (e) n += e.chunks.length; }); return n; }

/**
 * 增量刷新：只重解析 mtime/size 变化的文件，页内原地替换（文件序号稳定，posting 不用重映射）。
 * 返回 { changed, added, removed, total, full }。
 */
function sync({ full = false, quiet = false } = {}) {
  const t0 = Date.now();
  let files = full ? freshIndex() : loadFiles();
  let post = full ? {} : loadPost();
  if (!files) { files = freshIndex(); post = {}; }

  const current = collect();
  const locales = collectLocales(current.map((m) => m.p));
  const byRel = new Map();
  files.files.forEach((e, i) => { if (e) byRel.set(e.p, i); });

  const changed = [];
  const added = [];
  const seen = new Set();
  for (const meta of current) {
    seen.add(meta.p);
    const i = byRel.get(meta.p);
    if (i === undefined) { added.push(meta); continue; }
    const old = files.files[i];
    if (old.mtime !== meta.mtime || old.size !== meta.size) changed.push([i, meta]);
  }
  const removed = [];
  files.files.forEach((e, i) => { if (e && !seen.has(e.p)) removed.push(i); });

  const touch = changed.length + added.length + removed.length;
  if (!touch) {
    if (!quiet) console.log(`索引已是最新：${liveCount(files.files)} 文件 / ${chunkCount(files.files)} 块（${((Date.now() - t0) / 1000).toFixed(2)}s）`);
    return { changed: 0, added: 0, removed: 0, total: liveCount(files.files), full };
  }

  for (const i of removed) { stripFilePostings(post, i); files.files[i] = null; }
  for (const [i, meta] of changed) {
    stripFilePostings(post, i);
    files.files[i] = analyze(meta.p, readIf(path.join(root, meta.p)), meta, locales);
    addPostings(post, i, files.files[i]);
  }
  for (const meta of added) {
    const entry = analyze(meta.p, readIf(path.join(root, meta.p)), meta, locales);
    const i = files.files.length;
    files.files.push(entry);
    addPostings(post, i, entry);
  }

  const graph = buildGraph(files.files);
  graph.locale = locales;
  files.builtAt = now();
  files.head = headCommit();
  files.total = chunkCount(files.files);
  saveIndex(files, post, graph);
  ensureScaffold();

  if (!quiet) {
    console.log(`索引刷新：+${added.length} 改 ${changed.length} -${removed.length} → ${liveCount(files.files)} 文件 / ${files.total} 块（${((Date.now() - t0) / 1000).toFixed(2)}s）`);
  }
  return { changed: changed.length, added: added.length, removed: removed.length, total: liveCount(files.files), full, ms: Date.now() - t0 };
}

/** 读索引前确保新鲜：改动少就增量，改动多就整仓重建。 */
function ensureFresh() {
  const files = loadFiles();
  if (!files) return null;
  if (noSync) return files;
  const current = collect();
  const stamp = new Map();
  files.files.forEach((e) => { if (e) stamp.set(e.p, `${e.mtime}:${e.size}`); });
  let dirty = 0;
  for (const m of current) if (stamp.get(m.p) !== `${m.mtime}:${m.size}`) dirty += 1;
  const missing = files.files.filter((e) => e && !current.some((m) => m.p === e.p)).length;
  dirty += missing;
  if (!dirty) return files;
  const total = Math.max(1, liveCount(files.files));
  if (dirty > Math.max(400, total * 0.25)) sync({ full: true, quiet: true });
  else sync({ quiet: true });
  return loadFiles();
}

// ---------------------------------------------------------------- 语义层（map / aliases）

function ensureScaffold() {
  fs.mkdirSync(idxDir, { recursive: true });
  const gi = path.join(idxDir, ".gitignore");
  const want = ["*", "!.gitignore", `!${F_MAP}`, `!${F_ALIAS}`].join("\n") + "\n";
  if (readIf(gi) !== want) fs.writeFileSync(gi, want);
  const mp = path.join(idxDir, F_MAP);
  if (!fs.existsSync(mp)) {
    fs.writeFileSync(mp, [
      "# 语义地图 · 需求 → 文件",
      "",
      "> 每次 `find` 找到并确认过的答案，用 `map-add` 记一行；同一主题 find 两次不中就补一行。",
      "> 这一列会进 git，是这个索引里唯一「越用越准」的部分。",
      "",
      "| 需求（人话） | 主要文件 | 说明 |",
      "|---|---|---|",
      "",
    ].join("\n"));
  }
  const ap = path.join(idxDir, F_ALIAS);
  if (!fs.existsSync(ap)) writeJson(ap, { _说明: "项目黑话 → 英文标识符（与内置词表合并）；find 命中率不够时补这里", aliases: {} });
}

function loadAliases() {
  const mine = safeParse(readIf(path.join(idxDir, F_ALIAS)))?.aliases ?? {};
  const out = {};
  for (const [k, v] of Object.entries(BUILTIN_ALIAS)) out[k] = [...v];
  for (const [k, v] of Object.entries(mine)) out[k] = [...new Set([...(out[k] ?? []), ...(Array.isArray(v) ? v : [v])])];
  return out;
}

function loadMapRows() {
  if (!useMap) return [];
  const text = readIf(path.join(idxDir, F_MAP));
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 4) continue;
    const need = cells[1];
    if (!need || need === "需求（人话）" || /^[-: ]+$/.test(need)) continue;
    // 单元格允许 "路径:行"（多行用逗号/分号分隔）——地图能钉到具体行，命中时直接给这一行
    const pins = {};
    const files = cells[2].split(/[、,，;；\s]+/).map((raw) => {
      const s = raw.replace(/[`"']/g, "");
      const m = s.match(/^(.*?):(\d+)(?:-\d+)?$/);
      if (!m) return s;
      pins[m[1]] = Number(m[2]);
      return m[1];
    }).filter(Boolean);
    rows.push({ need, keys: need.split(/[、,，/;；\s]+/).filter((s) => s.length >= 2), files, pins, note: cells[3] ?? "" });
  }
  return rows;
}

// ---------------------------------------------------------------- find

function parsePosting(raw) {
  const out = [];
  let i = 0;
  while (i < raw.length) {
    let c = raw.indexOf(":", i);
    let e = raw.indexOf(",", c);
    if (e < 0) e = raw.length;
    out.push(Number(raw.slice(i, c)), Number(raw.slice(c + 1, e)));
    i = e + 1;
  }
  return out;
}

function queryTerms(q) {
  const cleaned = stripNoise(q);
  const terms = new Map();
  const add = (t, w) => {
    if (!t || t.length < 2 || t.length > 40) return;
    const cur = terms.get(t);
    if (cur === undefined || cur < w) terms.set(t, w);
  };
  for (const w of words(cleaned)) add(w, 1);
  const alias = loadAliases();
  for (const run of cleaned.match(CJK_RUN) ?? []) {
    add(run.slice(0, 24), 1);
    for (let i = 0; i + 2 <= run.length; i += 1) add(run.slice(i, i + 2), 0.5);
    for (let i = 0; i + 3 <= run.length; i += 1) add(run.slice(i, i + 3), 0.7);
    // 贪心取最长且不重叠的命中词（"多语言文案" → 多语言 + 文案，两个都展开；
    // 但 "数据目录" 不会把「数据」「据目」「目录」全展开，避免词表互相淹没）
    const taken = new Array(run.length).fill(false);
    const marks = [];
    for (const k of Object.keys(alias)) if (k.length >= 2 && run.includes(k)) marks.push(k);
    marks.sort((a, b) => b.length - a.length || a.localeCompare(b));
    for (const k of marks) {
      let at = run.indexOf(k);
      while (at >= 0) {
        if (taken.slice(at, at + k.length).every((x) => !x)) {
          for (let i = at; i < at + k.length; i += 1) taken[i] = true;
          for (const en of alias[k]) for (const w of words(en)) add(w, 0.7);
          break;
        }
        at = run.indexOf(k, at + 1);
      }
    }
  }
  // 双语桥：中文提问 → 词条（zh 文案）→ key / 英文文案 → 英文标识符。
  // 任何有平行语言包的项目（i18n/locale/messages/dict）都自动获得一层"中译英"，不需要维护词表。
  const loc = loadGraph().locale;
  const runs = (cleaned.match(CJK_RUN) ?? []).filter((r) => r.length >= 2);
  if (loc && runs.length) {
    const bg = new Set();
    for (const r of runs) for (let i = 0; i + 2 <= r.length; i += 1) bg.add(r.slice(i, i + 2));
    const hits = [];
    for (const key of Object.keys(loc)) {
      const [zh, en] = loc[key];
      if (!en || !zh) continue;
      let sc = 0;
      for (let i = 0; i + 2 <= zh.length; i += 1) if (bg.has(zh.slice(i, i + 2))) sc += 1;
      if (sc) hits.push([key, en, sc / Math.sqrt(zh.length + 2)]);
    }
    hits.sort((a, b) => b[2] - a[2]);
    // 只在「纯中文提问」时启用：一旦用户已经给了英文标识符，直接用标识符更准，桥接只会加噪
    const hasAscii = /[A-Za-z]{3,}/.test(cleaned);
    for (const [key, en, sc] of hasAscii ? [] : hits.slice(0, 3)) {
      const zh = loc[key][0];
      const overlap = sc * Math.sqrt(zh.length + 2);
      if (overlap < 2 || sc < 0.3 * Math.sqrt(zh.length + 2)) continue; // 至少两字重合、且占该文案三成
      for (const w of words(en)) add(w, 0.55);
      for (const w of words(key.replace(/[._\-]/g, " "))) add(w, 0.45);
    }
  }
  // 英文词形：单复数/派生（connection → connections，validate → validation）靠前缀扩展，权重要打折
  const keys = Object.keys(loadPost()).sort();
  const lowerBound = (arr, x) => {
    let lo = 0; let hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < x) lo = m + 1; else hi = m; }
    return lo;
  };
  const extra = [];
  for (const [t, mult] of terms) {
    if (!/^[a-z][a-z0-9]{2,}$/.test(t)) continue;
    const raw = loadPost()[t];
    if (raw && raw.split(",").length > 220) continue; // 高频词的前缀扩展只会放大噪声，还要白解析几万条
    let n = 0;
    for (let i = lowerBound(keys, t); i < keys.length && n < 24; i += 1) {
      const k = keys[i];
      if (!k.startsWith(t)) break;
      if (k === t || k.length > t.length + 8) continue;
      extra.push([k, mult * 0.5]);
      n += 1;
    }
    if (t.length > 4 && t.endsWith("s")) extra.push([t.slice(0, -1), mult * 0.7]);
  }
  for (const [t, w] of extra) {
    const cur = terms.get(t);
    if (cur === undefined || cur < w) terms.set(t, w);
  }
  return { cleaned, terms: [...terms.entries()] };
}

function pathWordsOf(rel) { return new Set(words(rel)); }

function find(query, { log = true } = {}) {
  const files = ensureFresh();
  if (!files) { console.error(`没有索引：${idxDir}`); console.error(`先跑一次：node ${process.argv[1]} init --root "${root}"`); process.exit(3); }
  const t0 = Date.now();
  const post = loadPost();
  const N = Math.max(1, files.total || chunkCount(files.files));
  const { cleaned, terms: termList } = queryTerms(query);
  const terms = new Map(termList);
  const scope = flag("--in", "");

  // AI 把问法转成「适配索引的关键词」（--kw "英文标识符,中文词"）：这类词是**有意挑的**，
  // 权重要高过人话里的散词，并单独记账用于「覆盖率」——候选必须**同时**覆盖多个关键词，
  // 否则一个高频词（agent / fork / 页面）就能把无关文件顶上来（这正是此前 teach 串台的根因）。
  const kwRaw = flag("--kw", "");
  const kwGroups = kwRaw
    ? kwRaw.split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean).map((raw) => ({ raw, terms: new Set(queryTerms(raw).terms.keys()) }))
    : [];
  for (const g of kwGroups) {
    for (const t of g.terms) {
      const boosted = (t.length >= 4 ? 2.2 : 1.6);
      if ((terms.get(t) ?? 0) < boosted) terms.set(t, boosted);
    }
  }

  const chunkScore = new Map();
  const chunkHits = new Map();
  const matched = [];
  for (const [t, mult] of terms) {
    const raw = post[t];
    if (!raw) continue;
    const list = parsePosting(raw);
    const df = list.length / 2;
    const idf = Math.log(1 + N / (1 + df));
    matched.push({ t, df, mult });
    for (let i = 0; i < list.length; i += 2) {
      const g = list[i];
      const w = list[i + 1];
      chunkScore.set(g, (chunkScore.get(g) ?? 0) + idf * w * mult);
      const hs = chunkHits.get(g) ?? [];
      if (hs.length < 6) hs.push(t);
      chunkHits.set(g, hs);
    }
  }

  // 按文件聚合：best + 0.35*second + 0.18*third
  const perFile = new Map();
  for (const [g, s] of chunkScore) {
    const fi = fileOfG(g);
    const arr = perFile.get(fi) ?? [];
    arr.push([chunkOfG(g), s, g]);
    perFile.set(fi, arr);
  }

  const mapRows = loadMapRows();
  const qn = norm(query);
  // 地图行的「覆盖门槛」：要求命中这行的 60% 以上（两词短句全中）才算这一行。
  // 早先「共享任意一个词就置顶」让 agent / fork 这类词横扫——实测教 5 条后 5 个问法里 3 个串台。
  const mapCover = (row) => {
    const hit = row.keys.filter((k) => qn.includes(norm(k))).length;
    const need = row.keys.length <= 2 ? row.keys.length : Math.ceil(row.keys.length * 0.6);
    return hit >= need ? hit / row.keys.length : 0;
  };
  const routeByFile = new Map();
  for (const r of loadGraph().routes ?? []) { if (!routeByFile.has(r.i)) routeByFile.set(r.i, []); routeByFile.get(r.i).push(r); }

  const docQuery = /(文档|规范|说明|指南|怎么用|用法|readme|design|spec|doc)/i.test(query);
  // 提问里带着「哪一层」的线索时，先按层收敛：问接口就别把引擎内部实现排前面
  const wantApi = /(接口|端点|路由|api|endpoint|rest|http)/i.test(query);
  const wantUi = /(页面|界面|按钮|弹窗|前端|组件|ui|样式|样式表)/i.test(query);
  const wantTest = /(测试|用例|单测|spec|test)/i.test(query);
  const API_LAYER = /(^|\/)(routes?|api|controllers?|handlers?|endpoints?)\//i;
  const UI_LAYER = /\.(tsx|jsx|vue|svelte|astro|css|scss|less)$/i;
  const results = [];
  for (const [fi, arr] of perFile) {
    const e = files.files[fi];
    if (!e) continue;
    if (scope && !e.p.includes(scope)) continue;
    arr.sort((a, b) => b[1] - a[1]);
    const top3 = arr.slice(0, 3).map((x) => x[1]);
    let s = top3[0] + (top3[1] ?? 0) * 0.35 + (top3[2] ?? 0) * 0.18;
    // 词覆盖：一个块同时命中更多查询词，比单个高频词更可信（"job 回调" 同时出现在 waiter.ts）
    const covHits = new Set(arr.slice(0, 3).flatMap(([, , g]) => chunkHits.get(g) ?? [])).size;
    s *= 0.7 + 0.5 * Math.min(1, covHits / Math.min(terms.size, 6));
    // 多块同命中：说明整个文件都在讲这件事（大页面/大模块的典型形态），给一点但不让它压过最精确的块
    const rest = arr.slice(3, 12).reduce((a, x) => a + x[1], 0);
    s += Math.min(top3[0] * 0.5, rest * 0.12);
    const why = [];
    const pw = pathWordsOf(e.p);
    const hits = new Set(arr.slice(0, 3).flatMap(([, , g]) => chunkHits.get(g) ?? []));
    // 关键词覆盖率：AI 给的关键词命中几个。命中 0 个直接出局，命中一半以上才可能排前面。
    let cov = null;
    if (kwGroups.length) {
      const covered = kwGroups.filter((g) => [...g.terms].some((t) => hits.has(t))).length;
      if (!covered) continue;
      cov = { covered, total: kwGroups.length };
      s *= 0.3 + 0.7 * (covered / kwGroups.length);
      if (covered < kwGroups.length) why.push(`cov ${covered}/${kwGroups.length}`);
    }
    // 路径命中按「概念覆盖」加成：路径里同时出现 model+connection，比正文里散落几个词更像答案
    const inPath = (t) => {
      if (pw.has(t)) return true;
      for (const w of pw) if (w.length > 2 && (w === `${t}s` || t === `${w}s` || (w.startsWith(t) && w.length <= t.length + 2))) return true;
      return false;
    };
    let pn = 0;
    for (const t of hits) if (inPath(t)) { pn += 1; if (pn <= 3) why.push(`path~${t}`); }
    if (pn) s *= 1 + 0.45 * Math.min(pn, 3);
    for (const t of hits) {
      if (e.syms.some(([n]) => n.toLowerCase() === t)) { s += 14; why.push(`sym=${t}`); break; }
      if (e.syms.some(([n]) => n.toLowerCase().includes(t) && t.length > 3)) { s += 5; why.push(`sym~${t}`); break; }
    }
    for (const r of routeByFile.get(fi) ?? []) {
      if ([...terms.keys()].some((t) => r.path.toLowerCase().includes(t) && t.length > 2)) { s += 8; why.push(`route ${r.m.toUpperCase()} ${r.path}`); break; }
    }
    let pin = 0;
    let mapHit = false;
    for (const row of mapRows) {
      const cover = mapCover(row);
      if (!cover) continue;
      const f = row.files.find((x) => e.p === x || e.p.endsWith("/" + x) || e.p.includes(x));
      if (!f) continue;
      const hitPin = Object.entries(row.pins).find(([k2]) => e.p === k2 || e.p.endsWith("/" + k2) || e.p.includes(k2))?.[1] ?? 0;
      s += Math.round(45 * cover); why.push(`map「${row.need}」`);
      pin = hitPin;
      mapHit = true;
      break;
    }
    if (wantApi && API_LAYER.test(e.p)) { s *= 1.35; why.push("layer:api"); }
    if (wantUi && UI_LAYER.test(e.p)) { s *= 1.3; why.push("layer:ui"); }
    if (TEST_FILE.test(e.p)) { s *= wantTest ? 1.6 : 0.5; if (!wantTest) why.push("test-"); }
    if (e.lang === "md" && !docQuery) s *= DOC_PATH.test(e.p) || /(^|\/)skills?\//.test(e.p) ? 0.4 : 0.62;
    if (e.lang === "data") s *= 0.5;
    const got = [...hits].filter((t) => terms.has(t) && !STOP.has(t));
    results.push({ fi, p: e.p, e, score: Math.round(s * 10) / 10, why, chunks: arr.slice(0, 3), pin, mapHit, cov, got });
  }

  // 地图先行：问法的词和代码完全对不上时（词面零命中），教过的文件也必须进候选，否则 teach 等于没生效。
  const byFi = new Map(results.map((r) => [r.fi, r]));
  for (const row of mapRows) {
    const cover = mapCover(row);
    if (!cover) continue;
    for (const f of row.files) {
      const fi = files.files.findIndex((e) => e && (e.p === f || e.p.endsWith("/" + f) || e.p.includes(f)));
      if (fi < 0) continue;
      const pin = Number(Object.entries(row.pins).find(([k2]) => files.files[fi].p === k2 || files.files[fi].p.endsWith("/" + k2) || files.files[fi].p.includes(k2))?.[1] ?? 0);
      const bonus = Math.round(45 * cover);
      const old = byFi.get(fi);
      if (old) { if (!old.mapHit) { old.mapHit = true; old.score += bonus; old.why.push(`map「${row.need}」`); old.pin = old.pin || pin; } continue; }
      const e = files.files[fi];
      const seeded = { fi, p: e.p, e, score: bonus, why: [`map「${row.need}」`], chunks: [], pin, mapHit: true, cov: null, got: [] };
      byFi.set(fi, seeded);
      results.push(seeded);
    }
  }

  // 纯按分数排：地图加分已经随覆盖比例进了分数（满覆盖 +45），不再「教过的一律置顶」——
  // 否则一条泛条目会把后来教的更贴切的答案压在下面（实测 teach 互相抢位）。
  results.sort((a, b) => b.score - a.score);
  const top = results.slice(0, limit);
  if (flags.has("--debug")) for (const r of results.slice(0, 15)) {
    console.log(`  ${String(r.score).padStart(7)}  ${r.p}  ${r.why.join(" ")}  terms=${[...new Set(r.chunks.flatMap(([, , g]) => chunkHits.get(g) ?? []))].join(",")}`);
  }

  // 命中行：只在入选文件的最佳块里找，避免整仓 grep
  const probe = [...new Set([...terms.keys()].filter((t) => t.length >= 2 && !STOP.has(t)))];
  for (const r of top) {
    r.lines = [];
    const seen = new Set();
    const fileText = readIf(path.join(root, r.p));
    if (!fileText) { r.sym = ""; r.at = 1; continue; }
    const lines = fileText.split("\n");
    r.at = r.pin || (r.chunks[0]?.[0] ?? 0) + 1;
    if (r.pin) {
      const text = (lines[r.pin - 1] ?? "").trim();
      if (text) { r.sym = pickChunkSymbol(r.e, r.chunks[0]); r.lines.push({ line: r.pin, text: text.slice(0, 160) }); continue; }
    }
    r.sym = pickChunkSymbol(r.e, r.chunks[0]);
    for (const c of r.chunks.slice(0, 2)) {
      let best = null;
      let bestN = 0;
      for (let ln = c[0] + 1; ln <= Math.min(c[0] + 150, lines.length); ln += 1) {
        const text = lines[ln - 1] ?? "";
        if (/^\s*(import|from|#include|use |require\()/.test(text)) continue;
        let n = 0;
        for (const t of probe) if (text.toLowerCase().includes(t)) n += 1;
        if (n > bestN) { bestN = n; best = { line: ln, text: text.trim().slice(0, 160) }; }
      }
      if (best && !seen.has(best.line)) { seen.add(best.line); r.lines.push(best); }
      if (r.lines.length >= 2) break;
    }
    if (!r.lines.length) {
      const text = (lines[r.at - 1] ?? "").trim();
      if (text) r.lines.push({ line: r.at, text: text.slice(0, 160) });
    }
  }

  if (log) logUsage({ t: now(), q: query, ms: Date.now() - t0, top: top.map((r) => r.p), mapped: top.some((r) => r.why.some((w) => w.startsWith("map"))) });
  return { query, root, scope, ms: Date.now() - t0, totalFiles: liveCount(files.files), chunks: files.total, terms: [...terms.entries()].map(([t, m]) => `${t}×${m}`), matched: matched.sort((a, b) => b.df - a.df).slice(0, 8), top, candidates: results.length, mapRows: mapRows.length, builtAt: files.builtAt, synced: lastSync };
}

/** chunk 起点行对应的符号名（块是从定义处切开的） */
function pickChunkSymbol(entry, chunkTriple) {
  if (!chunkTriple) return entry.syms?.[0]?.[0] ?? "";
  const startLine = chunkTriple[0] + 1;
  // chunk 自己的名字最可靠（切块时就按真声明命名）；syms 里可能有同行参数列表产生的假符号（C 的 `struct order`）
  const own = entry.chunks?.find((c) => c.s === startLine)?.name;
  if (own) return own;
  const hit = entry.syms.find(([, ln]) => ln === startLine);
  if (hit) return hit[0];
  const near = entry.syms.filter(([, ln]) => ln >= startLine && ln <= startLine + 3);
  return near.length ? near[0][0] : "";
}

function showFind(res) {
  if (!res.top.length) {
    console.log(`无候选：「${res.query}」`);
    console.log(`这是索引缺口，不是关键词不对。用 rg 之类确认位置后，一条命令把它教进来：`);
    console.log(`  node ${path.basename(process.argv[1])} teach "${res.query.replace(/"/g, "'")}" "<文件路径>[:行]" "<一句话>"`);
    console.log(`（teach 会写进 ${DIR}/${F_MAP} 并立刻复测，下次同一问法直接命中）`);
    return;
  }
  const head = `q: ${res.cleaned || res.query}   ${res.totalFiles} 文件 / ${res.chunks} 块 · ${res.ms}ms${res.synced ? ` · 已同步(${res.synced.changed || res.synced.added || res.synced.removed})` : ""}`;
  console.log(head);
  res.top.forEach((r, i) => {
    const flags = r.why.length ? `  ${r.why.join(" ")}` : "";
    console.log(`${i + 1}. ${r.p}:${r.at}${r.sym ? `  ${r.sym}` : ""}  [${r.score}]${flags}`);
    for (const l of r.lines) console.log(`   ${l.line}: ${l.text}`);
  });
  if (res.candidates > res.top.length) console.log(`… 另有 ${res.candidates - res.top.length} 个弱候选（--limit N 展开）`);
  const first = res.top[0];
  console.log(`next: 读上面命中行 → 需要全局关系时 explain ${first.sym || first.p} / impact ${first.p}`);
  if (!first.why.some((w) => w.startsWith("map"))) console.log(`      确认答案后加一行：teach "${res.query.replace(/"/g, "'")}" ${first.p}${first.at > 1 ? ":" + first.at : ""} "<说明>"`);
}

// ---------------------------------------------------------------- AI 主导检索（brief / plan）
//
// 分工：机器只负责「按给定线索检索并合并排名」，**线索由调用的 agent 翻**。
// agent 先 `brief` 看一眼项目摘要（目录/词汇/地图/路由），据此写 2~5 路探针，
// 一条 `plan` 并行执行、多路证据合并。人话→代码交给模型的理解力，检索交给倒排表。

const PROBE_KIND = new Set(["pin", "sym", "ident", "regex", "path", "word", "route", "map"]);
const PROBE_W = { pin: 6, sym: 3, map: 3.5, route: 2.2, ident: 2, regex: 1.8, path: 1.5, word: 1.2 };
const LINE_RANK = { pin: 0, sym: 0, map: 1, ident: 2, regex: 2, route: 2, word: 3, path: 4 };
const DOC_Q = /(文档|规范|说明|指南|怎么用|用法|readme|design|spec|doc)/i;
const TEST_Q = /(测试|用例|单测|spec|test|e2e)/i;
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DEFISH = /(function|class|interface|enum|struct|trait|impl|def |fn |func |const |let |var |=>|public |private |protected |async )/;

const _textCache = new Map();
function fileText(rel) {
  if (_textCache.has(rel)) return _textCache.get(rel);
  let t = "";
  try { if (fs.statSync(path.join(root, rel)).size <= 400_000) t = readIf(path.join(root, rel)); } catch { /* 读不到当空 */ }
  _textCache.set(rel, t);
  return t;
}

/** 可重复的取值参数（--p / --probe），普通 flag() 只拿第一个 */
function flagAll() {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a !== "--p" && a !== "--probe") continue;
    if (argv[i + 1] && !argv[i + 1].startsWith("--")) { out.push(argv[i + 1]); i += 1; }
  }
  return out;
}

function entryOfPath(files, rel) {
  const want = String(rel).replace(/^\.\//, "");
  let hit = files.files.find((e) => e && e.p === want);
  if (hit) return hit;
  hit = files.files.find((e) => e && e.p.endsWith("/" + want));
  if (hit) return hit;
  return files.files.find((e) => e && e.p.includes(want)) ?? null;
}

function symAt(entry, line) {
  if (!entry) return "";
  const own = (entry.chunks ?? []).find((c) => c.s <= line && line <= c.e);
  const near = (entry.syms ?? []).filter(([, ln]) => ln <= line && line - ln <= 40).sort((a, b) => b[1] - a[1]);
  return near[0]?.[0] ?? own?.name ?? "";
}

// ---------------------------------------------------------------- brief

/** 项目摘要：给 agent 做「怎么查」的判断用，不是给人看的目录树。带 --q 时先给地图里已有的答案。 */
function brief() {
  const files = ensureFresh();
  if (!files) {
    console.error(`没有索引：${idxDir}`);
    console.error(`先跑一次：node ${path.basename(process.argv[1])} init --root "${root}"`);
    process.exit(3);
  }
  const t0 = Date.now();
  const q = flag("--q", "");
  const depth = Math.max(1, Number(flag("--depth", "2")) || 2);
  const scope = flag("--in", "");
  const live = [];
  files.files.forEach((e) => { if (e && (!scope || e.p.includes(scope))) live.push(e); });
  const out = [];
  out.push(`# 索引摘要  ${scope ? `（限定 ${scope}）` : ""}`);
  out.push(`根 ${root} · ${live.length} 文件 / ${chunkCount(files.files)} 块 · 建索引 ${files.builtAt ?? "?"} · head ${files.head || "(无 git)"}`);
  const langs = new Map();
  for (const e of live) langs.set(e.lang, (langs.get(e.lang) ?? 0) + 1);
  out.push(`语言 ${[...langs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => `${k} ${n}`).join(" · ")}`);

  // 目录簇 + 下一层（最省事的结构线索：知道大概在哪个目录就能用 path 探针）
  const dirs = new Map();
  for (const e of live) {
    const parts = e.p.split("/");
    const key = parts.length === 1 ? "(根)" : parts.slice(0, Math.min(depth, parts.length - 1)).join("/");
    const d = dirs.get(key) ?? { n: 0, sub: new Set(), syms: [] };
    d.n += 1;
    if (parts.length > depth) d.sub.add(parts[depth]);
    if (d.syms.length < 60) for (const [n] of e.syms ?? []) if (!d.syms.includes(n)) d.syms.push(n);
    dirs.set(key, d);
  }
  const topDirs = [...dirs.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 24);
  const wmax = Math.min(30, Math.max(...topDirs.map(([k]) => k.length), 4));
  out.push("", `目录（深度 ${depth}，按文件数；→ 后是下一层名字，可直接当 path 探针）`);
  for (const [k, d] of topDirs) {
    const sub = [...d.sub].slice(0, 9).join(" ");
    out.push(`  ${k.padEnd(wmax)} ${String(d.n).padStart(5)}  ${sub ? `→ ${sub}` : ""}`);
  }

  // 高频标识符：写探针时的「代码里真有的词」，比问句里的散词可靠
  const post = loadPost();
  const N = Math.max(1, files.total || chunkCount(files.files));
  const dfCap = Math.max(12, Math.round(N * 0.06));
  const vocab = [];
  for (const k of Object.keys(post)) {
    if (!/^[a-z][a-z0-9]{3,}$/.test(k) || STOP.has(k)) continue;
    const df = (post[k].split(",").length / 2) | 0;
    if (df < 2 || df > dfCap) continue;
    vocab.push([k, df]);
  }
  vocab.sort((a, b) => b[1] - a[1]);
  out.push("", `高频标识符（df 2~${dfCap}）：直接拿来当 sym / ident 探针`);
  out.push("  " + vocab.slice(0, 56).map(([k, n]) => `${k}(${n})`).join(" "));

  const graph = loadGraph();
  if (graph.routes?.length) {
    out.push("", `路由 ${graph.routes.length} 条（问接口用 route 探针，或 routes 看全表）`);
    out.push("  " + graph.routes.slice(0, 8).map((r) => `${String(r.m || "").toUpperCase()} ${r.path}`).join(" · "));
  }
  const mine = Object.entries(safeParse(readIf(path.join(idxDir, F_ALIAS)))?.aliases ?? {});
  if (mine.length) out.push("", `黑话表 ${mine.length} 条：` + mine.slice(0, 12).map(([k, v]) => `${k}→${[].concat(v).join(",")}`).join(" · "));

  const rows = loadMapRows();
  if (q && rows.length) {
    const qn = norm(q);
    const hits = rows.map((row) => {
      const keys = row.keys.filter((k) => qn.includes(norm(k)));
      return { row, cover: keys.length ? keys.length / row.keys.length : 0 };
    }).filter((x) => x.cover > 0).sort((a, b) => b.cover - a.cover);
    if (hits.length) {
      out.push("", "地图命中：这个问题以前答过——直接读下面这几行，别再从头找");
      for (const { row, cover } of hits.slice(0, 4)) {
        out.push(`  ${row.files.join(" ")}${row.note ? `  （${row.note}）` : ""}  [地图「${row.need}」覆盖 ${Math.round(cover * 100)}%]`);
        for (const f of (row.pins ? Object.keys(row.pins) : []).slice(0, 2)) {
          const at = Number(row.pins[f]) || 1;
          const text = (readIf(path.join(root, f)).split("\n")[at - 1] ?? "").trim();
          if (text) out.push(`     ${f}:${at}  ${text.slice(0, 120)}`);
        }
      }
    }
  }
  if (rows.length) {
    out.push("", `地图 ${rows.length} 条（确认过的答案；问句像这些就直接 pin，不用再找）`);
    const shown = q ? rows.filter((r) => r.keys.some((k) => norm(q).includes(norm(k)))) : rows;
    for (const row of (shown.length ? shown : rows).slice(0, 12)) out.push(`  ${row.files.join(" ")}  ← ${row.need}`);
  }

  out.push("", "下一步：把问题翻成 2~5 路探针，一条命令并行查（别逐条试）");
  out.push(`  plan --root . --q "<原问题>" --p pin:"<文件>:<行>" --p sym:"<标识符>" --p path:"<目录>" --p word:"<中文说法>" --p ident:"<字面量>" --p regex:"<正则>"`);
  out.push("  选探针：知道大概文件→pin · 猜得到函数名→sym · 命名有规律→regex · 只知道模块→path · 纯人话/中文→word（i18n 反查自动生效）");
  out.push("  结果不对就改探针重跑（一次约 0.2s，比全仓 grep 快）；确认后 teach 一行，下次 brief --q 直接给答案");
  out.push(`（${Date.now() - t0}ms）`);
  console.log(out.join("\n"));
}

// ---------------------------------------------------------------- plan

function normProbe(raw) {
  let kind = "word";
  let v = "";
  let w = null;
  let line = 0;
  if (typeof raw === "string") {
    const i = raw.search(/[:=]/);
    const k = i > 0 ? raw.slice(0, i).trim().toLowerCase() : "";
    if (PROBE_KIND.has(k)) { kind = k; v = raw.slice(i + 1).trim(); } else v = raw.trim();
  } else if (raw && typeof raw === "object") {
    const k = String(raw.kind ?? raw.k ?? "word").trim().toLowerCase();
    kind = PROBE_KIND.has(k) ? k : "word";
    v = String(raw.v ?? raw.value ?? raw.q ?? raw.probe ?? "").trim();
    if (raw.w) w = Number(raw.w);
    if (raw.line) line = Number(raw.line);
    if (kind === "pin" && line && !/:\d+/.test(v)) v = `${v}:${line}`;
  }
  if (!w || !Number.isFinite(w)) w = PROBE_W[kind];
  return { kind, v, w, line };
}

/** 字面量扫描（ident / regex）：索引抽不到符号时的兜底，也是「知道确切代码片段」时最准的一路 */
function scanLiteral(pr, add) {
  let re;
  try {
    if (pr.kind === "regex") re = new RegExp(pr.v, "i");
    else {
      // 标识符按词边界匹配（`JobWaiter` 不该命中 `JobWaiterOptions`）；带标点的字面量按原样匹配
      const wordish = /^[\w$]+$/.test(pr.v);
      re = new RegExp(wordish ? `\\b${escRe(pr.v)}\\b` : escRe(pr.v));
    }
  } catch { return 0; }
  let filesHit = 0;
  for (const e of loadFiles().files) {
    if (!e || filesHit > 400) continue;
    const text = fileText(e.p);
    if (!text || !re.test(text)) continue;
    filesHit += 1;
    const lines = text.split("\n");
    let n = 0;
    for (let i = 0; i < lines.length && n < 3; i += 1) {
      if (!re.test(lines[i])) continue;
      const defish = DEFISH.test(lines[i]);
      add(e.p, i + 1, Math.max(0.5, (defish ? 1 : 0.82) - n * 0.1), symAt(e, i + 1), defish ? "def" : "hit");
      n += 1;
    }
  }
  return filesHit;
}

function runPlan(plan) {
  const files = ensureFresh();
  if (!files) {
    console.error(`没有索引：${idxDir}`);
    console.error(`先跑一次：node ${path.basename(process.argv[1])} init --root "${root}"`);
    process.exit(3);
  }
  const t0 = Date.now();
  const q = String(plan.q ?? "").trim();
  const scope = flag("--in", "") || String(plan.in ?? "");
  const ctx = Math.max(0, Number(flag("--ctx", String(plan.ctx ?? 0))) || 0);
  const probes = (plan.probes ?? []).map(normProbe).filter((p) => p.v);
  if (!probes.length) {
    console.error('用法: plan --p sym:"<标识符>" --p path:"<目录>" --p word:"<中文说法>" [--q "<原问题>"] [--ctx N]');
    console.error('      plan --file plan.json（{"q":"…","probes":[{"kind":"sym","v":"…"}]}）；先 brief 看项目摘要');
    process.exit(64);
  }
  if (useMap && q) probes.push({ kind: "map", v: q, w: PROBE_W.map });

  const acc = new Map();
  const report = [];
  for (const pr of probes) {
    const raw = [];
    const add = (p, line, s, sym, ev) => { if (p && (!scope || p.includes(scope))) raw.push({ p, line: Number(line) || 0, s: Math.max(0, s), sym: sym ?? "", ev: ev ?? "" }); };

    if (pr.kind === "pin") {
      const m = pr.v.match(/^(.*?)(?::(\d+))?$/);
      const e = entryOfPath(files, m[1]);
      if (e) {
        const line = Number(m[2] || 0) || (pr.line && !m[2] ? pr.line : 0) || e.syms?.[0]?.[1] || 1;
        add(e.p, line, 1, symAt(e, line), "pin");
      }
    } else if (pr.kind === "sym") {
      const v = pr.v.replace(/\(.*$/, "").trim();
      const low = v.toLowerCase();
      files.files.forEach((e) => {
        if (!e) return;
        for (const [n, ln] of e.syms ?? []) {
          const nl = n.toLowerCase();
          if (nl === low) add(e.p, ln, 1, n, "sym=");
          else if (low.length >= 3 && nl.startsWith(low)) add(e.p, ln, 0.72, n, "sym~");
          else if (low.length >= 4 && nl.includes(low)) add(e.p, ln, 0.45, n, "sym?");
        }
      });
      if (!raw.length) scanLiteral({ kind: "ident", v }, add);
    } else if (pr.kind === "ident" || pr.kind === "regex") {
      scanLiteral(pr, add);
    } else if (pr.kind === "path") {
      const toks = [...new Set(words(pr.v))].filter((t) => t.length >= 2);
      if (!toks.length) { report.push({ kind: pr.kind, v: pr.v, n: 0, files: 0 }); continue; }
      files.files.forEach((e) => {
        if (!e) return;
        const lp = e.p.toLowerCase();
        const n = toks.filter((t) => lp.includes(t)).length;
        if (n) add(e.p, e.syms?.[0]?.[1] ?? 1, n / toks.length, "", `path ${n}/${toks.length}`);
      });
    } else if (pr.kind === "word") {
      const { terms } = queryTerms(pr.v);
      const post = loadPost();
      const N = Math.max(1, files.total || chunkCount(files.files));
      const chunkScore = new Map();
      for (const [t, mult] of terms) {
        const rawP = post[t];
        if (!rawP) continue;
        const list = parsePosting(rawP);
        const idf = Math.log(1 + N / (1 + list.length / 2));
        for (let i = 0; i < list.length; i += 2) chunkScore.set(list[i], (chunkScore.get(list[i]) ?? 0) + idf * list[i + 1] * mult);
      }
      const best = new Map();
      for (const [g, s] of chunkScore) {
        const fi = fileOfG(g);
        const cur = best.get(fi);
        if (!cur || s > cur[1]) best.set(fi, [chunkOfG(g), s]);
      }
      for (const [fi, [ci, s]] of best) {
        const e = files.files[fi];
        if (!e) continue;
        const ch = e.chunks?.[ci];
        add(e.p, ch ? ch.s : 1, s, ch?.name ?? "", "word");
      }
    } else if (pr.kind === "route") {
      const v = pr.v.replace(/^\//, "").toLowerCase();
      for (const r of loadGraph().routes ?? []) {
        const e = files.files[r.i];
        if (!e) continue;
        const hay = `${r.m ?? ""} ${r.path ?? ""}`.toLowerCase();
        if (hay.includes(v)) add(e.p, r.line ?? 1, 1, "", `route ${r.path}`);
      }
    } else if (pr.kind === "map") {
      const qn = norm(pr.v);
      for (const row of loadMapRows()) {
        const cover = (() => { const hit = row.keys.filter((k) => qn.includes(norm(k))).length; return hit ? hit / row.keys.length : 0; })();
        if (!cover) continue;
        for (const f of row.files) {
          const e = entryOfPath(files, f);
          if (!e) continue;
          const pin = Number(Object.entries(row.pins ?? {}).find(([k]) => e.p === k || e.p.endsWith("/" + k) || e.p.includes(k))?.[1] ?? 0);
          add(e.p, pin, cover, "", `map「${row.need}」`);
        }
      }
    }

    // 探针内部归一化（保排名、消量纲），再按探针权重累加；每文件每探针只留最强的一条命中
    const mx = raw.reduce((a, h) => Math.max(a, h.s), 0) || 1;
    for (const h of raw) {
      const rec = acc.get(h.p) ?? { p: h.p, score: 0, probes: new Set(), hits: [] };
      const s = h.s / mx;
      rec.score += pr.w * s;
      rec.probes.add(pr.kind);
      const same = rec.hits.find((x) => x.kind === pr.kind);
      if (same) { if (s > same.s) Object.assign(same, { s, line: h.line, sym: h.sym, ev: h.ev }); }
      else rec.hits.push({ kind: pr.kind, s, line: h.line, sym: h.sym, ev: h.ev, v: pr.v });
      acc.set(h.p, rec);
    }
    report.push({ kind: pr.kind, v: pr.v, n: raw.length, files: new Set(raw.map((h) => h.p)).size });
  }

  const all = [...acc.values()].filter((r) => !scope || r.p.includes(scope));
  for (const r of all) {
    // 探针覆盖率：多路证据都指到同一个文件，比单路高分更可信
    r.score *= 0.55 + 0.45 * (r.probes.size / probes.length);
    if (TEST_FILE.test(r.p) && !TEST_Q.test(q)) r.score *= 0.45;
    if (/\.md$/.test(r.p) && !DOC_Q.test(q)) r.score *= 0.55;
    if (/\.(json|ya?ml|lock)$/.test(r.p) && !DOC_Q.test(q)) r.score *= 0.6;
    r.hits.sort((a, b) => (LINE_RANK[a.kind] ?? 9) - (LINE_RANK[b.kind] ?? 9) || b.s - a.s);
    const best = r.hits.find((h) => h.line) ?? r.hits[0];
    r.at = best?.line || 1;
    r.sym = best?.sym || symAt(entryOfPath(files, r.p), r.at);
    r.probe = r.hits.map((h) => (h.ev ? `${h.kind}:${h.ev}` : h.kind)).slice(0, 4).join(" ");
    r.score = Math.round(r.score * 100) / 100;
  }
  all.sort((a, b) => b.score - a.score);
  const top = all.slice(0, limit);
  for (const r of top) {
    const text = fileText(r.p);
    const lines = text ? text.split("\n") : [];
    const at = Math.min(Math.max(1, r.at), Math.max(1, lines.length));
    r.at = at;
    r.lines = [{ line: at, text: (lines[at - 1] ?? "").trim().slice(0, 160) }];
    if (ctx) {
      const from = Math.max(1, at - ctx);
      const to = Math.min(lines.length, at + ctx);
      r.ctx = [];
      for (let ln = from; ln <= to && r.ctx.length < ctx * 2 + 1; ln += 1) r.ctx.push({ line: ln, text: (lines[ln - 1] ?? "").slice(0, 200) });
    }
  }

  const res = {
    q, root, scope, ms: Date.now() - t0, totalFiles: liveCount(files.files),
    probes: probes.map((p) => ({ kind: p.kind, v: p.v })), report, top,
    candidates: all.length, mapRows: loadMapRows().length, builtAt: files.builtAt, synced: lastSync,
  };
  logUsage({ t: now(), q: q || probes.map((p) => p.v).join(" "), ms: res.ms, top: top.map((r) => r.p), plan: probes.length, kinds: report.map((r) => r.kind), mapped: top.some((r) => r.hits.some((h) => h.kind === "map")) });
  return res;
}

function showPlan(res) {
  console.log(`q: ${res.q || "(只给探针)"}   ${res.probes.length} 探针 · ${res.totalFiles} 文件 · ${res.ms}ms`);
  const leg = res.report.map((r) => `${r.kind}「${r.v.length > 26 ? r.v.slice(0, 26) + "…" : r.v}」→${r.files}文件`).join(" · ");
  if (leg) console.log(`探针: ${leg}`);
  if (!res.top.length) {
    console.log("0 命中：探针和代码没有共同的词，换一路再说（按性价比）：");
    console.log("  pin   \"<文件>:<行>\"      你已经知道大概在哪——直接钉，最省事");
    console.log("  ident \"TeamView\"         确切标识符/字面量（英文、大小写按代码写）");
    console.log("  regex \"fork\\w*From\"      记得命名规律但记不准全名");
    console.log("  path  \"engine/agent\"     只知道模块/目录");
    console.log("  word  \"派生 快照 提交\"    纯人话、中文（含 i18n 文案反查）");
    console.log(`  也可以 brief --in <目录> 缩小范围，或 find "<原问题>" 走词汇检索兜底`);
    return;
  }
  res.top.forEach((r, i) => {
    console.log(`${i + 1}. ${r.p}:${r.at}${r.sym ? `  ${r.sym}` : ""}  [${r.score}]  ${r.probe}`);
    if (r.ctx) {
      for (const l of r.ctx) console.log(`   ${l.line === r.at ? ">" : " "} ${String(l.line).padStart(4)}: ${l.text}`);
    } else {
      for (const l of r.lines) console.log(`   ${l.line}: ${l.text}`);
    }
  });
  if (res.candidates > res.top.length) console.log(`… 另有 ${res.candidates - res.top.length} 个弱候选（--limit N 展开）`);
  const best = res.top[0];
  console.log(`next: 读上面命中行确认 → 对上就 teach "${(res.q || "").replace(/"/g, "'")}" ${best.p}:${best.at} "说明"（下次 1 步命中）`);
  if (!best.hits.some((h) => h.kind === "pin" || h.kind === "sym")) console.log(`      还想更准：加一路 sym/ident 探针（用上面的符号名重跑），或 brief --in ${path.posix.dirname(best.p)}`);
}

function loadPlan() {
  const plan = { q: flag("--q", "") || positional.join(" ").trim(), probes: [] };
  const file = flag("--file", "");
  if (file) {
    let text = "";
    try { text = file === "-" ? fs.readFileSync(0, "utf8") : readIf(path.resolve(file)); } catch { text = ""; }
    const j = safeParse(text);
    if (!j) { console.error(`plan 文件读不出 JSON：${file}`); process.exit(64); }
    plan.q = String(j.q ?? plan.q ?? "").trim();
    if (j.in) plan.in = j.in;
    if (j.ctx) plan.ctx = j.ctx;
    plan.probes.push(...(Array.isArray(j.probes) ? j.probes : []));
  }
  plan.probes.push(...flagAll());
  return plan;
}

// ---------------------------------------------------------------- explain / impact / routes

function needIndex() {
  const files = ensureFresh();
  if (!files) { console.error(`没有索引：${idxDir}；先跑 init`); process.exit(3); }
  return files;
}

/** 参数 → 文件序号集合（支持路径片段、a:line、符号名） */
function resolveTargets(files, arg) {
  const graph = loadGraph();
  const out = new Set();
  const asFile = arg.replace(/:\d+(-\d+)?$/, "");
  files.files.forEach((e, i) => {
    if (!e) return;
    if (e.p === asFile || e.p.endsWith("/" + asFile) || e.p.includes(asFile)) out.add(i);
  });
  if (out.size) return { kind: "file", idx: [...out] };
  const key = arg.toLowerCase();
  files.files.forEach((e, i) => {
    if (!e) return;
    for (const [n] of e.syms) if (n.toLowerCase() === key) { out.add(i); break; }
  });
  if (out.size) return { kind: "symbol", idx: [...out] };
  // 模糊：路径或符号里含这个词
  const fuzzy = new Set();
  files.files.forEach((e, i) => { if (e && (e.p.toLowerCase().includes(key) || e.syms.some(([n]) => n.toLowerCase().includes(key)))) fuzzy.add(i); });
  return { kind: fuzzy.size ? "fuzzy" : "none", idx: [...fuzzy].slice(0, 20), graph };
}

function explain(arg) {
  const files = needIndex();
  const graph = loadGraph();
  const t = resolveTargets(files, arg);

  if (t.kind === "none") {
    console.log(`未找到：${arg}（退出码 0，未找到也是结论）`);
    console.log(`换更短的片段，或 find "<一句需求>" 从语义侧进入`);
    return;
  }

  if (t.kind === "file" || t.kind === "fuzzy") {
    for (const i of t.idx.slice(0, 3)) {
      const e = files.files[i];
      if (!e) continue;
      console.log(`${e.p}   ${e.lang} · ${e.loc} 行 · ${e.chunks.length} 块`);
      const syms = e.syms.slice(0, 12).map(([n, l]) => `${n}@${l}`).join(" ");
      if (syms) console.log(`  定义: ${syms}${e.syms.length > 12 ? ` …(+${e.syms.length - 12})` : ""}`);
      const chunks = e.chunks.slice(0, 8).map((c) => `${c.name || "?"}[${c.s}:${c.e}]`).join(" ");
      if (chunks) console.log(`  结构: ${chunks}${e.chunks.length > 8 ? " …" : ""}`);
      const rts = (graph.routes ?? []).filter((r) => r.i === i);
      if (rts.length) console.log(`  路由: ${rts.map((r) => `${r.m.toUpperCase()} ${r.path}`).join(" · ")}`);
      const deps = (e.refs ?? []).map((d) => files.files[d]?.p).filter(Boolean);
      if (deps.length) console.log(`  依赖(${deps.length}): ${deps.slice(0, 8).join(" ")}${deps.length > 8 ? " …" : ""}`);
      const rev = (graph.importers?.[i] ?? []).map((d) => files.files[d]?.p).filter(Boolean);
      if (rev.length) console.log(`  被引用(${rev.length}): ${rev.slice(0, 8).join(" ")}${rev.length > 8 ? " …" : ""}`);
      const hist = history(e.p);
      if (hist) console.log(`  近期: ${hist}`);
    }
    return;
  }

  // 符号模式
  const key = arg.toLowerCase();
  const defs = [];
  files.files.forEach((e, i) => {
    if (!e) return;
    for (const [n, ln] of e.syms) if (n.toLowerCase() === key) defs.push({ i, p: e.p, n, ln, e });
  });
  if (!defs.length) { console.log(`符号未命中：${arg}`); return; }
  const callers = [];
  files.files.forEach((e, i) => { if (e && e.calls?.includes(defs[0].n)) callers.push(e.p); });
  for (const d of defs.slice(0, 6)) {
    const chunk = d.e.chunks.find((c) => c.s <= d.ln && d.ln <= c.e) ?? d.e.chunks[0];
    console.log(`${d.n}  ${d.p}:${d.ln}${chunk ? `  [${chunk.s}-${chunk.e}]` : ""}`);
  }
  if (callers.length) console.log(`调用方(${callers.length}): ${callers.slice(0, 10).join(" ")}${callers.length > 10 ? " …" : ""}`);
  const defIdx = new Set(defs.map((d) => d.i));
  const users = [...new Set(defIdx)].flatMap((i) => (graph.importers?.[i] ?? []).map((d) => files.files[d]?.p)).filter(Boolean);
  const uniq = [...new Set(users)];
  if (uniq.length) console.log(`引用该文件的(${uniq.length}): ${uniq.slice(0, 10).join(" ")}${uniq.length > 10 ? " …" : ""}`);
  const h = history(defs[0].p);
  if (h) console.log(`近期: ${h}`);
}

function history(rel) {
  const r = spawnSync("git", ["-C", root, "log", "-2", "--format=%h %ad %s", "--date=short", "--", rel], { encoding: "utf8" });
  if (r.status !== 0 || !r.stdout.trim()) return "";
  return r.stdout.trim().split("\n").join(" | ").slice(0, 220);
}

function impact(arg) {
  const files = needIndex();
  const graph = loadGraph();
  const depth = Math.max(1, Math.min(8, Number(flag("--depth", "3")) || 3));
  const t = resolveTargets(files, arg);
  if (t.kind === "none") { console.log(`未找到：${arg}`); return; }
  const seen = new Map();
  let frontier = t.idx.filter((i) => files.files[i]);
  for (const i of frontier) seen.set(i, 0);
  for (let d = 1; d <= depth && frontier.length; d += 1) {
    const next = [];
    for (const i of frontier) {
      for (const from of graph.importers?.[i] ?? []) {
        if (seen.has(from) || !files.files[from]) continue;
        seen.set(from, d);
        next.push(from);
      }
    }
    frontier = next;
  }
  const byLevel = new Map();
  for (const [i, d] of seen) {
    if (d === 0) continue;
    const p = files.files[i].p;
    if (!byLevel.has(d)) byLevel.set(d, []);
    byLevel.get(d).push(p);
  }
  console.log(`起点: ${t.idx.map((i) => files.files[i]?.p).filter(Boolean).join(" ")}`);
  for (const [d, list] of [...byLevel.entries()].sort((a, b) => a[0] - b[0])) {
    const tests = list.filter((p) => TEST_FILE.test(p));
    console.log(`波及 ${d} 跳 (${list.length})${tests.length ? ` · 测试 ${tests.length}` : ""}: ${list.slice(0, 12).join(" ")}${list.length > 12 ? ` …(+${list.length - 12})` : ""}`);
  }
  const all = [...seen.keys()].filter((i) => TEST_FILE.test(files.files[i].p));
  if (all.length) console.log(`建议先跑: ${all.slice(0, 12).map((i) => files.files[i].p).join(" ")}`);
  if (seen.size === 1) console.log("没有其它文件引用它：改这里的影响面就是这个文件本身（仍要跑构建/类型检查）");
}

function routes(filter = "") {
  const files = needIndex();
  const graph = loadGraph();
  const list = (graph.routes ?? []).filter((r) => !filter || r.path.includes(filter) || r.p.includes(filter));
  if (!list.length) { console.log(`没有路由记录${filter ? `（过滤：${filter}）` : ""}：这个项目可能没有框架路由，或用的是没识别的写法`); return; }
  for (const r of list.slice(0, 80)) console.log(`${(r.m || "any").toUpperCase().padEnd(6)} ${r.path}   ${r.p}:${r.line}`);
  if (list.length > 80) console.log(`… 共 ${list.length} 条`);
}

// ---------------------------------------------------------------- doctor / stats / 写入

function doctor() {
  const files = loadFiles();
  const size = (f) => { try { return fs.statSync(path.join(idxDir, f)).size; } catch { return 0; } };
  if (!files) { console.log(`没有索引：${idxDir}`); console.log(`node ${process.argv[1]} init --root "${root}"`); process.exit(1); }
  const current = collect();
  const stamp = new Map();
  files.files.forEach((e) => { if (e) stamp.set(e.p, `${e.mtime}:${e.size}`); });
  const changed = current.filter((m) => stamp.get(m.p) !== `${m.mtime}:${m.size}`).length;
  const curSet = new Set(current.map((m) => m.p));
  const removed = files.files.filter((e) => e && !curSet.has(e.p)).length;
  const live = files.files.filter(Boolean);
  const noSym = live.filter((e) => CODE_LANGS.has(e.lang) && e.syms.length === 0);
  const byLang = {};
  for (const e of live) byLang[e.lang] = (byLang[e.lang] ?? 0) + 1;
  const mb = (n) => `${(n / 1e6).toFixed(1)}MB`;
  const g = loadGraph();
  console.log(`root      ${files.root}`);
  console.log(`builtAt   ${files.builtAt}  (${((Date.now() - Date.parse(files.builtAt)) / 3600e3).toFixed(1)}h ago)`);
  console.log(`commit    ${files.head || "(非 git)"}${files.head && headCommit() && files.head !== headCommit() ? `  ← 当前 ${headCommit()}（索引落后于代码，find 会自动补）` : ""}`);
  console.log(`规模      ${live.length} 文件 · ${files.total} 块 · 倒排 ${Object.keys(loadPost()).length} 词`);
  console.log(`索引体积  files ${mb(size(F_FILES))} · post ${mb(size(F_POST))} · graph ${mb(size(F_GRAPH))}`);
  console.log(`新鲜度    变更 ${changed} · 已删 ${removed}${changed + removed ? "（下次 find 自动同步）" : " ✅"}`);
  console.log(`语义层    地图 ${loadMapRows().length} 行 · 别名 ${Object.keys(loadAliasFile())}/内置 ${Object.keys(BUILTIN_ALIAS).length}`);
  console.log(`路由      ${(g.routes ?? []).length} 条 · 测试文件 ${(g.tests ?? []).length}`);
  console.log(`语言      ${Object.entries(byLang).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(" ")}`);
  if (noSym.length) console.log(`无符号抽取  ${noSym.length} 个（抽不到结构 → 只能靠关键词命中）: ${noSym.slice(0, 5).map((e) => e.p).join(" ")}`);
  console.log(`判定      ${changed + removed > live.length * 0.3 ? "过期偏多 → build --full" : "可用"}`);
  return changed + removed;
}

function loadAliasFile() {
  return safeParse(readIf(path.join(idxDir, F_ALIAS)))?.aliases ?? {};
}

function mapAdd(need, file, note = "") {
  ensureScaffold();
  const p = path.join(idxDir, F_MAP);
  const row = `| ${need} | \`${file.replace(/`/g, "")}\` | ${note} |`;
  let text = readIf(p);
  if (!text.includes("| 需求（人话） |")) text = text.replace(/\n*$/, "\n") + "\n| 需求（人话） | 主要文件 | 说明 |\n|---|---|---|\n";
  // 同一个需求只留一行：重复 teach 是「改主意」，不是「再来一条」
  const lines = text.split("\n").filter((l) => !l.startsWith(`| ${need} |`));
  const tail = lines.join("\n").replace(/\n+$/, "\n");
  fs.writeFileSync(p, tail + row + "\n");
  console.log(`已记一行：${need} → ${file}`);
}

function aliasAdd(zh, en) {
  ensureScaffold();
  const p = path.join(idxDir, F_ALIAS);
  const data = safeParse(readIf(p)) ?? { aliases: {} };
  data.aliases = data.aliases ?? {};
  data.aliases[zh] = [...new Set([...(data.aliases[zh] ?? []), ...String(en).split(/[,、\s]+/).filter(Boolean)])];
  writeJson(p, data);
  console.log(`已记别名：${zh} → ${data.aliases[zh].join(", ")}`);
}


// ---------------------------------------------------------------- 闭环：用法记录 / teach / hook / stats

const noUsage = flags.has("--no-usage") || process.env.CODEINDEX_NO_USAGE === "1";

/** 每次 find 记一行（不入库）：q / 耗时 / 前几名 / 是否靠地图命中。用来回答「该教哪几条」。 */
function logUsage(rec) {
  if (noUsage) return;
  try {
    const p = path.join(idxDir, F_USAGE);
    let size = 0;
    try { size = fs.statSync(p).size; } catch { /* 首次 */ }
    if (size > 512 * 1024) {
      const keep = readIf(p).split("\n").filter(Boolean).slice(-300);
      fs.writeFileSync(p, keep.join("\n") + "\n");
    }
    fs.appendFileSync(p, JSON.stringify(rec) + "\n");
  } catch { /* 记不上不影响查询 */ }
}

function readUsage() {
  return readIf(path.join(idxDir, F_USAGE)).split("\n").filter(Boolean).map(safeParse).filter(Boolean);
}

/** map-add + 立刻复测：一条命令完成「教 → 验证」，是这个索引越用越准的唯一入口。 */
function teach(need, file, note = "") {
  ensureScaffold();
  const tgt = file.replace(/:\d+(?:-\d+)?$/, "").replace(/^\.\//, "");
  const files = loadFiles();
  if (files && !files.files.some((e) => e && (e.p === tgt || e.p.endsWith("/" + tgt)))) {
    console.log(`没写：${tgt} 不在索引范围内（路径写错？用 find 输出里的路径；没建过索引用 init）`);
    return 2;
  }
  mapAdd(need, file, note);
  const res = find(need, { log: false });
  const rank = res.top.findIndex((r) => r.p === tgt || r.p.endsWith("/" + tgt)) + 1;
  logUsage({ t: now(), q: need, ms: res.ms, top: res.top.map((r) => r.p), teach: tgt, mapped: true });
  if (rank === 1) console.log(`复测：第 1 名 ${res.top[0].p}:${res.top[0].at} · ${res.ms}ms —— 下次同一问法直接命中`);
  else if (rank > 1) console.log(`复测：第 ${rank} 名（${res.ms}ms）—— 已进前 ${rank}，问法再贴近代码用词会更稳`);
  else console.log(`复测：仍没进候选（${res.ms}ms）—— 这个问法和该文件的词差太远：补一句 alias-add 或换个问法再 teach`);
  return 0;
}

const HOOK_BEGIN = "<!-- code-index:begin";
const HOOK_END = "<!-- code-index:end -->";

function hookBlock() {
  const me = path.resolve(process.argv[1]);
  return [
    `${HOOK_BEGIN} — 由 code-index 生成，重跑 hook 可刷新，勿手改 -->`,
    "## 找代码先查索引（别一上来全仓 grep）",
    "",
    "本目录有机器索引 `.codeindex/`。定位一个功能走三步（≈1s，含读代码）：",
    "",
    "```bash",
    `node ${me} brief --root . --q "<你的问题>"          # 1. 看摘要：目录簇 / 高频标识符 / 已确认答案`,
    `node ${me} plan  --root . --q "<你的问题>" \\       # 2. 多路探针一次查完（--ctx 直接带上下文）`,
    `  --p sym:"<猜的标识符>" --p path:"<目录>" --p word:"<中文说法>" --ctx 3`,
    `node ${me} teach "<你怎么问的>" <文件>[:行] "说明"  # 3. 答案不对就教一行，下次 1 步命中`,
    `node ${me} explain <符号|文件> --root .             # 定义 + 谁在用 + 近期提交`,
    `node ${me} impact <文件|符号> --root .              # 改这里波及哪些文件 / 该先跑哪些测试`,
    "```",
    "",
    "探针：`pin` 文件:行 · `sym` 标识符 · `ident` 字面量 · `regex` 正则 · `path` 目录 · `word` 人话/中文 · `route` 接口。",
    "规矩：① 定位从 brief/plan 开始，命中就停下读那几行，别先全仓搜；② 索引自动跟随改动（每次查询前增量同步），不用手工 sync；③ 没命中或答错就 teach 一行（写进 `.codeindex/map.md`，随仓库提交，越用越准）；④ 定位最多 5 次工具调用（1 brief + ≤3 plan + 1 read），还不中就换探针种类或收窄 --in；⑤ `.codeindex/` 删掉无损。",
    HOOK_END,
  ].join("\n");
}

function writeHook(rel) {
  const p = path.join(root, rel);
  const body = hookBlock();
  let text = readIf(p);
  if (text.includes(HOOK_BEGIN)) text = text.replace(/<!-- code-index:begin[\s\S]*?<!-- code-index:end -->/, body);
  else if (text) text = text.replace(/\n*$/, "\n\n") + body + "\n";
  else text = `# ${path.basename(root)} — Agent 须知\n\n${body}\n`;
  if (readIf(p) !== text) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return { file: rel, changed: true };
  }
  return { file: rel, changed: false };
}

/** 把「先查索引」的规矩写进工程里任何 agent 都会读到的文件（幂等，只碰标记块内部）。 */
function hook() {
  const explicit = flag("--file", "");
  const known = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
  const targets = explicit ? [explicit] : known.filter((f) => fs.existsSync(path.join(root, f)));
  const list = targets.length ? targets : ["AGENTS.md"];
  if (flags.has("--check")) {
    const missing = list.filter((f) => !readIf(path.join(root, f)).includes(HOOK_BEGIN));
    if (missing.length) { console.error(`未挂索引规矩：${missing.join(", ")}`); process.exit(1); }
    console.log(`已挂：${list.join(", ")}`);
    return;
  }
  for (const f of list) {
    const r = writeHook(f);
    console.log(`${r.changed ? "写入" : "已是最新"}：${r.file}`);
  }
}

function stats() {
  const stale = doctor();
  const rows = readUsage();
  const mapRows = loadMapRows();
  const covered = (q) => mapRows.some((r) => r.keys.some((k) => norm(q).includes(norm(k))));
  const byQ = new Map();
  for (const r of rows) {
    if (!r.q || r.teach) continue;
    const a = byQ.get(r.q) ?? { n: 0, miss: 0, mapped: 0, top: [] };
    a.n += 1;
    if (!r.top?.length) a.miss += 1;
    if (r.mapped) a.mapped += 1;
    a.top = r.top ?? a.top;
    byQ.set(r.q, a);
  }
  const asked = [...byQ.entries()];
  const avg = rows.length ? Math.round(rows.reduce((s, r) => s + (r.ms ?? 0), 0) / rows.length) : 0;
  console.log("");
  console.log(`用法      查询 ${rows.length} 次（plan ${rows.filter((r) => r.plan).length} 次）· 空结果 ${rows.filter((r) => !r.top?.length).length} · 平均 ${avg}ms · 教过 ${rows.filter((r) => r.teach).length} 行`);
  if (!asked.length) { console.log(`建议      还没有使用记录：先 find 几次，这里会列出「重复问仍不中」和「该教哪几条」`); return stale; }
  const unfixed = asked.filter(([q, a]) => a.miss > 0 && a.miss === a.n && !covered(q)).sort((a, b) => b[1].n - a[1].n);
  const hot = asked.filter(([q, a]) => a.n >= 2 && !covered(q) && !unfixed.some(([x]) => x === q)).sort((a, b) => b[1].n - a[1].n);
  if (unfixed.length) {
    console.log(`仍不中    ${unfixed.length} 句（问了 ${unfixed.reduce((s, [, a]) => s + a.n, 0)} 次都没答案，优先 teach）`);
    for (const [q, a] of unfixed.slice(0, 5)) console.log(`          ${a.n}× ${q}`);
  }
  if (hot.length) {
    console.log(`该教      ${hot.length} 句问过 ≥2 次还靠现场检索（教一行下次就稳）`);
    for (const [q, a] of hot.slice(0, 5)) console.log(`          ${a.n}× ${q}   → 现 top1: ${a.top[0] ?? "(空)"}`);
  }
  if (!unfixed.length && !hot.length) console.log(`建议      常用问法都已在地图上，保持 teach 即可`);
  return stale;
}

// ---------------------------------------------------------------- 主流程


if (cmd === "help" || flags.has("--help")) {
  console.log(readIf(process.argv[1]).split("*/")[0].replace(/^#!.*\n/, "").replace(/^\/\*\*?/, "").replace(/^ \* ?/gm, ""));
} else if (cmd === "init" || cmd === "build") {
  ensureScaffold();
  const r = sync({ full: flags.has("--full") || flags.has("--force") || cmd === "init" });
  if (!fs.existsSync(path.join(idxDir, F_FILES))) process.exit(1);
  if (!flags.has("--no-hook")) {
    for (const f of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"].filter((x) => fs.existsSync(path.join(root, x)) || x === "AGENTS.md")) {
      const w = writeHook(f);
      if (w.changed) console.log(`已把「先查索引」写进 ${w.file}（agent 会自己读到，--no-hook 可关）`);
    }
  }
  console.log(`就绪：node ${path.basename(process.argv[1])} find "<一句需求>"  ·  索引在 ${path.join(root, DIR)}`);
} else if (cmd === "sync") {
  lastSync = sync({});
} else if (cmd === "find" || cmd === "search") {
  const q = positional.join(" ").trim();
  if (!q) { console.error('用法: find "<一句需求>" [--root DIR] [--limit 6] [--in 路径]'); process.exit(64); }
  const res = find(q);
  if (asJson) console.log(JSON.stringify({ ...res, top: res.top.map((r) => ({ p: r.p, at: r.at, sym: r.sym, score: r.score, why: r.why, lines: r.lines })) }, null, 2));
  else showFind(res);
  process.exit(res.top.length ? 0 : 2);
} else if (cmd === "brief") {
  brief();
} else if (cmd === "plan") {
  const res = runPlan(loadPlan());
  if (asJson) console.log(JSON.stringify({ ...res, top: res.top.map((r) => ({ p: r.p, at: r.at, sym: r.sym, score: r.score, probe: r.probe, lines: r.lines, ctx: r.ctx })) }, null, 2));
  else showPlan(res);
  process.exit(res.top.length ? 0 : 2);
} else if (cmd === "explain") {
  explain(positional.join(" ").trim());
} else if (cmd === "impact") {
  impact(positional.join(" ").trim());
} else if (cmd === "routes") {
  routes(positional.join(" ").trim());
} else if (cmd === "stats") {
  stats();
} else if (cmd === "doctor" || cmd === "check") {
  const stale = doctor();
  // check 给 CI / git hook 用：索引落后于工作树就退出 1
  if (cmd === "check" && stale > 0) { console.error(`索引过期：${stale} 个文件未同步（node code-index.mjs sync）`); process.exit(1); }
} else if (cmd === "probe") {
  const [rel, lineArg] = positional;
  if (!rel) { console.error('用法: probe <相对路径> [行号]   # 看某块实际进了索引的词与权重'); process.exit(64); }
  const files = loadFiles();
  const meta = collect().find((m) => m.p === rel || m.p.endsWith("/" + rel));
  if (!meta) { console.error("文件不在索引范围：" + rel); process.exit(2); }
  const entry = analyze(meta.p, readIf(path.join(root, meta.p)), meta, loadGraph().locale ?? {});
  const at = Number(lineArg ?? 0);
  console.log(`${entry.p}  ${entry.loc} 行 · ${entry.chunks.length} 块 · 符号 ${entry.syms.map((x) => x[0]).slice(0, 8).join(" ")}`);
  entry.chunks.forEach((c, ci) => {
    if (at && !(c.s <= at && at <= c.e)) return;
    const bag = entry.toks[ci] ?? new Map();
    const top = [...bag.entries()].sort((a, b) => b[1] - a[1]);
    console.log(`[${ci}] ${c.name || "(无名)"} ${c.s}-${c.e} · ${bag.size} 词`);
    if (!at) return;
    console.log("  " + top.slice(0, 40).map(([t, w]) => `${t}:${w}`).join("  "));
  });
} else if (cmd === "map-add") {
  const [need, file, note] = positional;
  if (!need || !file) { console.error('用法: map-add "<需求词>" "<相对路径>[:行]" ["说明"]'); process.exit(64); }
  mapAdd(need, file, note ?? "");
} else if (cmd === "teach") {
  const [need, file, note] = positional;
  if (!need || !file) { console.error('用法: teach "<你怎么问的>" "<相对路径>[:行]" ["说明"]'); process.exit(64); }
  const rc = teach(need, file, note ?? "");
  if (rc) process.exit(rc);
} else if (cmd === "hook") {
  hook();
} else if (cmd === "alias-add") {
  const [zh, en] = positional;
  if (!zh || !en) { console.error('用法: alias-add "<中文词>" "en1,en2"'); process.exit(64); }
  aliasAdd(zh, en);
} else {
  console.error(`未知命令：${cmd}`);
  process.exit(64);
}
