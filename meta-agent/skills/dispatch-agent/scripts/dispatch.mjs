#!/usr/bin/env node
// dispatch-agent —— 与其他已注册 Agent 点对点通信（走平台本机 HTTP）。
//
// 为什么是 Node 而不是 bash：技能要给 **Linux 的 dev 运行态** 和 **Windows 的桌面版** 同时用。
// 旧版 dispatch.sh 依赖 `python3`（做 JSON 解析/转义）——Git Bash 里没有，Windows 直接不能用；
// 而两边都保证有 node（平台把当前 node 的目录注入了 Agent shell 的 PATH，见 server/platform.ts）。
// 所以这里只用 Node 内置模块，零第三方依赖。
//
// 用法:
//   dispatch.mjs --list [--port P]
//   dispatch.mjs <agent> "<prompt>" [--timeout N] [--port P] [--json] [--abort-on-timeout]
//   dispatch.mjs <agent> --prompt-file <路径> [选项]   # 正文从文件读（正文含换行/引号时用这条）
//   dispatch.mjs --session <id> "<prompt>" [选项]      # 在已有会话上续聊（多轮）
//
// 为什么有 --prompt-file：正文一旦拼进命令行，就得赌调用方 shell 的引号与换行规则。
// Windows 的 cmd 把换行当命令分隔符、不认 POSIX 单引号——2026-11-10 平台派活就是这么连续失败 191 次的。
// 正文落盘、命令行只传路径，两边完全同形。
//
// 原理: POST /api/sessions → POST /api/sessions/:id/messages
//       → 轮询 GET /api/sessions/:id 直到 executionStatus 不再是 running。
// 约定: session 与状态打到 stderr；回复正文只打到 stdout（便于被直接引用）。
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const HELP = `用法:
  dispatch.mjs --list
  dispatch.mjs <agent> "<prompt>" [--timeout N] [--port P] [--json] [--abort-on-timeout]
  dispatch.mjs <agent> --prompt-file <路径> [选项]
  dispatch.mjs --session <id> "<prompt>" [选项]
  dispatch.mjs --session <id> --prompt-file <路径> [选项]
  dispatch.mjs --a2a <url> "<prompt>" [--timeout N] [--json]   # 调外部 A2A Agent（跨平台/跨机器）
  dispatch.mjs --a2a-card <url> [--json]                        # 只看外部 Agent 的 Agent Card
选项:
  --list               列出本平台可用 Agent（名 + 描述 + 是否锁定）
  --session <id>       在已有会话上续聊（多轮沟通）
  --a2a <url>          调外部 A2A Agent（url = 站点根或 agent-card.json）
  --a2a-card <url>     拉取并打印外部 Agent 的 Agent Card
  --prompt-file <路径> 从文件读正文（UTF-8；正文含换行/引号时用它，代替命令行里的 "<prompt>"）
  --timeout <秒>       等待完成的秒数（默认 1800）
  --port <端口>        平台端口（默认读 PROTO_AGENT_API_BASE / listen.json，否则 8091）
  --json               stdout 输出结构化 JSON
  --abort-on-timeout   超时后请求中止目标执行

退出码：0 成功 · 1 失败/未能完成 · 3 等待超时（目标可能仍在运行）
  -h, --help           显示帮助`;

/**
 * 读 `--prompt-file` 的正文。
 *
 * 失败必须**明确报错并退出**：读不到文件却当成空正文发出去，目标 Agent 会收到一条空消息、
 * 平台记录一次「已完成」，看起来像成功了——比直接失败难查得多。
 */
function readPromptFile(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    process.stderr.write(`读不到 --prompt-file：${file}（${error?.code ?? error?.message ?? error}）\n`);
    process.exit(2);
  }
}

function usage(code = 2) {
  process.stderr.write(`${HELP}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    mode: "dispatch", agent: "", prompt: "", promptFile: "", session: "", a2aUrl: "",
    timeout: Number(process.env.DISPATCH_TIMEOUT ?? 1800), port: process.env.PROTO_AGENT_PORT ?? "",
    json: false, abortOnTimeout: false, positionals: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = (name) => {
      if (i + 1 >= argv.length) { process.stderr.write(`缺少 ${name} 的值\n`); usage(); }
      return argv[++i];
    };
    if (a === "--list") opts.mode = "list";
    else if (a === "--a2a") { opts.mode = "a2a"; opts.a2aUrl = value("--a2a"); }
    else if (a === "--a2a-card") { opts.mode = "a2a-card"; opts.a2aUrl = value("--a2a-card"); }
    else if (a === "--session") opts.session = value("--session");
    else if (a === "--prompt-file") opts.promptFile = value("--prompt-file");
    else if (a === "--timeout") opts.timeout = Number(value("--timeout"));
    else if (a === "--port") opts.port = value("--port");
    else if (a === "--json") opts.json = true;
    else if (a === "--abort-on-timeout") opts.abortOnTimeout = true;
    else if (a === "-h" || a === "--help") usage(0);
    else if (a === "--") opts.positionals.push(...argv.slice(i + 1)), (i = argv.length);
    else if (a.startsWith("-") && a !== "-") { process.stderr.write(`未知参数: ${a}\n`); usage(); }
    else opts.positionals.push(a);
  }
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) { process.stderr.write("--timeout 必须是正数\n"); usage(); }
  return opts;
}

/** 平台数据根：PROTO_AGENT_DATA > PROTO_AGENT_HOME > 各平台默认（与 server/data-home.ts 对齐）。 */
function dataRootCandidates() {
  const out = [];
  if (process.env.PROTO_AGENT_DATA) out.push(process.env.PROTO_AGENT_DATA);
  if (process.env.PROTO_AGENT_HOME) out.push(process.env.PROTO_AGENT_HOME);
  if (process.platform === "win32" && process.env.APPDATA) out.push(path.join(process.env.APPDATA, "proto-agent-desktop"));
  if (process.platform === "darwin") out.push(path.join(os.homedir(), "Library", "Application Support", "proto-agent-desktop"));
  out.push(path.join(os.homedir(), ".local", "share", "proto-agent"));
  return out;
}

/** 解析平台 base URL：--port > PROTO_AGENT_API_BASE > PROTO_AGENT_PORT > listen.json > 8091。 */
function resolveBase(explicitPort) {
  if (explicitPort) return `http://127.0.0.1:${explicitPort}`;
  const apiBase = process.env.PROTO_AGENT_API_BASE?.trim();
  if (apiBase) return apiBase.replace(/\/$/, "");
  for (const root of dataRootCandidates()) {
    try {
      const info = JSON.parse(readFileSync(path.join(root, "runtime", "listen.json"), "utf8"));
      if (info?.port) return `http://127.0.0.1:${info.port}`;
    } catch { /* 下一个候选 */ }
  }
  return "http://127.0.0.1:8091";
}

async function request(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { status: res.status, body };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errText = (body) => (typeof body === "string" ? body : JSON.stringify(body ?? ""));

/**
 * 用显示名派发时的提醒：服务端会把唯一的显示名解析回身份名（`agents.load()`），所以正常情况下
 * 派发是通的；这里只在「撞了多个显示名」或老服务端上给一句该怎么办，绝不自己替换名字。
 */
async function displayNameHint(base, agent) {
  if (!agent) return "";
  const { status, body } = await request(`${base}/api/agents`).catch(() => ({ status: 0, body: null }));
  if (status !== 200) return "";
  // 比较口径与服务端一致：NFKC 归一 + 去不可见字符 + 去空白 + 大小写不敏感。
  const key = (value) => String(value ?? "").normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "").trim().toLowerCase();
  const wanted = key(agent);
  const hit = (body?.data ?? []).filter((item) => key(item.displayName) === wanted);
  if (hit.length === 1) return `\n提示：「${agent}」是显示名，身份名是「${hit[0].name}」（两者都可用，身份名最稳）。`;
  if (hit.length > 1) return `\n提示：「${agent}」是多台智能体的显示名（${hit.map((item) => item.name).join("、")}），请用身份名。`;
  return "";
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const base = resolveBase(opts.port);

  if (opts.mode === "list") {
    if (opts.positionals.length) { process.stderr.write("--list 不接受位置参数\n"); usage(); }
    const { status, body } = await request(`${base}/api/agents`).catch((e) => ({ status: 0, body: e.message }));
    if (status !== 200) { process.stderr.write(`✗ 无法连接平台 ${base}（${status}）：${errText(body)}\n`); process.exit(1); }
    for (const a of body?.data ?? []) {
      // 括号里是给人看的显示名（存在 Agent 自己的 manifest 里）；派发只用前面的身份名。
      const display = a.displayName && a.displayName !== a.name ? `（${a.displayName}）` : "";
      process.stdout.write(`- ${a.name ?? ""}${display}${a.locked ? " [已锁定]" : ""}  ${a.description ?? ""}\n`);
    }
    process.stderr.write("提示：括号里是显示名（给人看的）。派发写身份名最稳；写显示名在唯一命中时也能派到。\n");
    return;
  }

  // 外部 A2A Agent：发现卡片 / 发消息。真正调用在平台侧完成（/api/a2a/*），脚本只做传输。
  if (opts.mode === "a2a" || opts.mode === "a2a-card") {
    const url = opts.a2aUrl;
    if (!url) { process.stderr.write("缺少 A2A 地址\n"); usage(); }
    if (opts.mode === "a2a-card") {
      const { status, body } = await request(`${base}/api/a2a/card`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url }) }).catch((e) => ({ status: 0, body: e.message }));
      if (status !== 200) { process.stderr.write(`✗ 拉取 Agent Card 失败（HTTP ${status}）：${errText(body)}\n`); process.exit(1); }
      const card = body?.data?.card ?? {};
      if (opts.json) { process.stdout.write(`${JSON.stringify({ endpoint: body?.data?.endpoint ?? null, card })}\n`); return; }
      process.stdout.write(`${card.name ?? "(未命名)"}  ${card.version ? `v${card.version}` : ""}\n`);
      if (card.description) process.stdout.write(`${card.description}\n`);
      process.stdout.write(`endpoint: ${body?.data?.endpoint ?? url}\n`);
      for (const s of card.skills ?? []) process.stdout.write(`- ${s.id ?? s.name ?? ""}  ${s.description ?? s.name ?? ""}\n`);
      return;
    }
    if (opts.positionals.length !== 1) { process.stderr.write('用法: dispatch.mjs --a2a <url> "<prompt>"\n'); usage(); }
    const [text] = opts.positionals;
    // 平台侧会把总时限也纳入轮询；这里给 HTTP 请求留出余量。
    const { status, body } = await request(`${base}/api/a2a/send`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url, text, totalTimeoutMs: opts.timeout * 1000 }),
    }, (opts.timeout + 30) * 1000).catch((e) => ({ status: 0, body: e.message }));
    const data = body?.data ?? {};
    if (status !== 200) {
      process.stderr.write(`✗ A2A 调用失败（HTTP ${status}）：${errText(body)}\n`);
      if (opts.json) process.stdout.write(`${JSON.stringify({ endpoint: url, state: "failed", text: "", error: errText(body) })}\n`);
      process.exit(1);
    }
    process.stderr.write(`a2a=${data.agentName ?? "?"} endpoint=${data.endpoint ?? url} state=${data.state}\n`);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ endpoint: data.endpoint ?? url, agent: data.agentName ?? null, state: data.state, taskId: data.taskId ?? null, contextId: data.contextId ?? null, reply: data.text ?? "" })}\n`);
    } else if (data.text) {
      process.stdout.write(data.text.endsWith("\n") ? data.text : `${data.text}\n`);
    }
    if (data.state !== "completed" && data.state !== "message") process.exit(1);
    return;
  }

  let { agent, session } = opts;
  let prompt = opts.prompt;
  // 正文只有两个来源：命令行位置参数，或 --prompt-file（二者互斥，不同时给）。
  if (opts.promptFile) {
    prompt = readPromptFile(opts.promptFile);
    if (session) {
      if (opts.positionals.length !== 0) { process.stderr.write("给了 --prompt-file 就不要再给位置参数\n"); usage(); }
    } else if (opts.positionals.length === 1) {
      [agent] = opts.positionals;
    } else {
      usage();
    }
  } else if (session) {
    if (opts.positionals.length !== 1) { process.stderr.write('用法: dispatch.mjs --session <id> "<prompt>"\n'); usage(); }
    [prompt] = opts.positionals;
  } else {
    if (opts.positionals.length !== 2) usage();
    [agent, prompt] = opts.positionals;
  }
  if (prompt.trim() === "") { process.stderr.write("正文是空的：位置参数或 --prompt-file 都没给出内容\n"); usage(); }

  let sid = session;
  if (!sid) {
    const { status, body } = await request(`${base}/api/sessions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent }),
    }).catch((e) => ({ status: 0, body: e.message }));
    sid = body?.data?.id ?? "";
    if (status !== 200 && status !== 201 || !sid) {
      const hint = await displayNameHint(base, agent);
      process.stderr.write(`✗ 建会话失败（agent=${agent}）：${errText(body)}${hint}\n`);
      if (opts.json) process.stdout.write(`${JSON.stringify({ sessionId: null, agent, state: "failed", reply: "", error: `建会话失败: ${errText(body)}` })}\n`);
      process.exit(1);
    }
  }
  process.stderr.write(`session=${sid} agent=${agent || "?"}\n`);

  const posted = await request(`${base}/api/sessions/${sid}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt }),
  }).catch((e) => ({ status: 0, body: e.message }));
  if (posted.status !== 202 && posted.status !== 200) {
    process.stderr.write(`✗ 发送消息失败（HTTP ${posted.status}）：${errText(posted.body)}\n`);
    if (opts.json) process.stdout.write(`${JSON.stringify({ sessionId: sid, agent, state: "failed", reply: "", error: `HTTP ${posted.status}: ${errText(posted.body)}` })}\n`);
    process.exit(1);
  }

  const deadline = Date.now() + opts.timeout * 1000;
  let detail = {};
  let state = "";
  let agentName = "";
  for (;;) {
    detail = await request(`${base}/api/sessions/${sid}`).then((r) => r.body?.data ?? {}).catch(() => ({}));
    state = detail.executionStatus ?? "";
    agentName = detail.agent ?? "";
    if (state !== "running") break;
    if (Date.now() >= deadline) {
      process.stderr.write(`✗ 超时（${opts.timeout}s）：目标 Agent 仍在运行（session=${sid}）\n`);
      if (opts.abortOnTimeout) {
        await request(`${base}/api/sessions/${sid}/abort`, { method: "POST" }).catch(() => undefined);
        process.stderr.write(`  已请求中止（session=${sid}）\n`);
      } else {
        process.stderr.write(`  任务仍在后台运行；可稍后用 --session ${sid} 续聊/取回复\n`);
      }
      if (opts.json) process.stdout.write(`${JSON.stringify({ sessionId: sid, agent: agentName || agent, state: "timeout", reply: "", error: `等待超时 ${opts.timeout}s` })}\n`);
      // 超时用独占退出码 3：调用方（如后台任务的 peer 面板）必须能把「到时间上限」和「真跑失败」
      // 分开，否则同一句「跑失败了（退出码 1）」会把两件事说成一件。
      process.exit(3);
    }
    await sleep(2000);
  }

  const messages = Array.isArray(detail.messages) ? detail.messages : [];
  let reply = "";
  let errorMessage = detail.lastError ?? "";
  if (state === "succeeded") {
    // 精确匹配本轮 user 消息的 executionId；匹配不到就只回落到"没有 executionId"的场景，
    // 绝不回落到上一条旧回复（否则会把历史结果当成这一轮的结果）。
    let exid;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "user") { exid = messages[i].executionId; break; }
    }
    if (exid) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m?.role === "assistant" && m.executionId === exid) { reply = m.text ?? ""; break; }
      }
    } else {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m?.role === "assistant" && m.text) { reply = m.text; break; }
      }
    }
  }

  process.stderr.write(`state=${state} agent=${agentName || agent} session=${sid}\n`);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ sessionId: sid, agent: agentName || agent, state, reply, error: errorMessage || null })}\n`);
  } else if (reply) {
    process.stdout.write(reply.endsWith("\n") ? reply : `${reply}\n`);
  }
  if (state !== "succeeded") process.exit(1);
}

main().catch((e) => { process.stderr.write(`✗ ${e?.stack ?? e}\n`); process.exit(1); });
