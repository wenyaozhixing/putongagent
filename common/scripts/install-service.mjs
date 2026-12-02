#!/usr/bin/env node
// 把平台装成"自己的 systemd 用户单元"（Linux）。这是**唯一推荐的常驻启动方式**。
//
//   node common/scripts/install-service.mjs                      # 按本目录当安装目录，装到当前用户
//   node common/scripts/install-service.mjs --dir /path/to/dev --port 8091
//   node common/scripts/install-service.mjs --print               # 只把渲染结果打到 stdout，不落盘
//   node common/scripts/install-service.mjs --max-memory 6G       # 改平台 cgroup 的硬上限
//
// 为什么必须收口到单元（2026-11-01 两次平台被 systemd-oomd 整组杀掉）：
//   平台此前"谁拉起来就住在谁的 cgroup 里"。部署脚本用 systemd-run 起临时单元跑部署、再在里面
//   `&` 起平台 → 平台之后 spawn 的一切（agent CLI、构建、测试、浏览器）都记在那个临时单元账上；
//   单元停了进程还在（journal 原话 "remains running after unit stopped"），oomd 就按死单元的账
//   把它连锅端。有固定单元后：记账正确、MemoryMax/ManagedOOMPreference 有落点、Restart 才真的生效。
//
// 这个脚本只做"装/更新文件 + daemon-reload + enable"，**不重启**平台：
// 重启会打断正在跑的会话，那是部署脚本（skills/platform-dev-release/install-and-restart.sh）的事。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEMPLATE_DIR = path.join(ROOT, "common", "deploy");

const argv = process.argv.slice(2);
function flag(name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0;
}
function option(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) fail(`--${name} 后面要跟一个值`);
  return value;
}
function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const INSTALL_DIR = path.resolve(option("dir", ROOT));
// 允许 `--unit protoagent.service`：把 .service 后缀去掉，否则会落成 protoagent.service.service。
const UNIT = option("unit", "protoagent").replace(/\.service$/, "");
const PORT = option("port", "8091");
const HOST = option("host", "127.0.0.1");
// 参数直接进单元文件，不校验就会变成“看着装好了、启动时才炸”：
// `--port abc` → `Environment=API_PORT=abc` → server.mjs 里 `Number('abc')=NaN`，端口静默跑偏；
// `--unit ../../x` → 写到 ~/.config 之外。
if (!/^\d+$/.test(PORT) || Number(PORT) < 1 || Number(PORT) > 65535) {
  fail(`--port 要 1–65535 的整数（拿到 ${JSON.stringify(PORT)}）`);
}
if (!/^[A-Za-z0-9_.@:-]+$/.test(UNIT) || UNIT.startsWith(".")) {
  fail(`--unit 只能是单元名，不能带路径（拿到 ${JSON.stringify(UNIT)}）`);
}
const MAX_MEMORY = option("max-memory", "10G");
const CONFIG_HOME = option("config-home", process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"));
const PRINT_ONLY = flag("print");
const NO_ENABLE = flag("no-enable");
const NO_RELOAD = flag("no-reload");
// --config-home 只改“文件写到哪”，改不了 systemd 去哪里读用户单元（它读的是守护进程自己的
// ~/.config/systemd/user）。两者对不上时 daemon-reload / enable 会作用到**另一份**单元上，
// 甚至把真实目录里同名单元的 enable 状态改掉 —— 这种“看着成功、实际改错对象”的操作直接拒绝。
const ALT_CONFIG_HOME = CONFIG_HOME !== (process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config"));
if (ALT_CONFIG_HOME && !PRINT_ONLY && (!NO_RELOAD || !NO_ENABLE)) {
  fail("--config-home 只能用来生成/校验文件：systemd 永远读 ~/.config/systemd/user，对那个目录 daemon-reload / enable 没意义。请加 --no-reload --no-enable，或去掉 --config-home");
}

if (process.platform !== "linux" && !PRINT_ONLY) {
  fail(`systemd 用户单元只适用于 Linux（当前 ${process.platform}）；Windows/macOS 用各自的安装方式`);
}

// node 执行体：装成发行版时自带 node/node；源码检出态用当前进程的 node（版本必须 ≥20）。
const bundledNode = path.join(INSTALL_DIR, "node", "node");
const NODE = path.resolve(option("node", existsSync(bundledNode) ? bundledNode : process.execPath));

if (!existsSync(path.join(INSTALL_DIR, "common", "scripts", "server.mjs"))) {
  fail(`${INSTALL_DIR} 不是平台安装目录（缺 common/scripts/server.mjs）`);
}
if (!existsSync(NODE)) fail(`node 可执行文件不存在：${NODE}`);

function render(file) {
  const template = readFileSync(path.join(TEMPLATE_DIR, file), "utf8");
  const values = {
    DIR: INSTALL_DIR,
    NODE,
    PORT,
    HOST,
    MAX_MEMORY,
    UNIT,
    HOME: os.homedir(),
    PATH: pathValue,
  };
  const rendered = template.replace(/\{\{(\w+)\}\}/g, (whole, key) => (key in values ? values[key] : whole));
  if (rendered.includes("{{")) fail(`${file} 里有没被替换的占位符：${rendered.match(/\{\{\w+\}\}/g)?.join(", ") ?? "不完整的 {{ }}"}`);
  return rendered;
}

const unitFile = path.join(CONFIG_HOME, "systemd", "user", `${UNIT}.service`);
const dropInDir = path.join(CONFIG_HOME, "systemd", "user", `${UNIT}.service.d`);
const dropInFile = path.join(dropInDir, "10-oom.conf");

/** 已装单元里的 PATH（用户单元不继承登录 shell 的 PATH，只能显式写）。 */
function existingPath() {
  try {
    // 单元里这行可能带引号（`Environment="PATH=…"`）：不认这种写法就会回落成当前进程的 PATH，
    // 正好是那条注释里警告过的事故（拿部署单元的瘦 PATH 重写了单元）。
    const line = readFileSync(unitFile, "utf8").split("\n")
      .find((candidate) => /^Environment="?PATH=/.test(candidate));
    return line?.replace(/^Environment="?PATH=/, "").replace(/"$/, "");
  } catch { return undefined; }
}

// PATH 决定平台 spawn 出来的子进程（agent CLI、git、node）能不能被找到。**已装单元优先**：
// 部署脚本自己是在 systemd-run 的临时 scope 里跑的，那里的 PATH 只有 /usr/local/bin:/usr/bin:/bin，
// 拿它重写单元会让平台重启后找不到 nvm/node/agent CLI —— 一次部署就能把环境改坏，而且不报错。
const pathValue = option("path", undefined)
  ?? existingPath()
  ?? process.env.PATH?.trim()
  ?? "/usr/local/bin:/usr/bin:/bin";

// 单元里没有 node 就等于平台起不来（ExecStart 是绝对路径，起得来的是它，起不来的是它的子进程）。
// 只警告不中止：用户可能就是要用别处的 node。
const nodeDir = path.dirname(NODE);
if (!pathValue.split(":").includes(nodeDir)) {
  console.warn(`! 单元 PATH 里没有 node 所在目录 ${nodeDir}：平台能起，但它 spawn 的 agent CLI / git / npm 可能找不到（要改请加 --path）`);
}

const files = [
  { file: unitFile, content: render("protoagent.service.in") },
  { file: dropInFile, content: render("protoagent-oom.conf.in") },
];

if (PRINT_ONLY) {
  for (const { file, content } of files) console.log(`# ---- ${file} ----\n${content}`);
  process.exit(0);
}

let changed = 0;
for (const { file, content } of files) {
  const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  if (current === content) { console.log(`= 未变：${file}`); continue; }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
  console.log(`✓ 已写入：${file}`);
  changed += 1;
}

function systemctl(...ctlArgs) {
  return spawnSync("systemctl", ["--user", ...ctlArgs], { encoding: "utf8" });
}

if (!NO_RELOAD) {
  const reload = systemctl("daemon-reload");
  if (reload.status !== 0) fail(`systemctl --user daemon-reload 失败：${(reload.stderr || reload.stdout || "").trim()}`);
  console.log("✓ daemon-reload");
}

if (!NO_ENABLE) {
  const enable = systemctl("enable", `${UNIT}.service`);
  if (enable.status !== 0) fail(`systemctl --user enable 失败：${(enable.stderr || enable.stdout || "").trim()}`);
  console.log(`✓ 已设为开机自启（graphical-session.target）`);
}

console.log(`
下一步（不会打断会话，随时可做）：
  启动 / 重启平台：systemctl --user restart ${UNIT}.service
  看状态：        systemctl --user status ${UNIT}.service
${changed === 0 ? "" : "注意：单元文件改了但正在跑的实例不受影响，要生效得 restart 一次。\n"}`);
