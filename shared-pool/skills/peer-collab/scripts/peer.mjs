#!/usr/bin/env node
/**
 * 协作派活（peer batch）的命令行入口——只用 Node 内置能力（`fetch`），零依赖。
 *
 * 为什么有它：批次的操作面是十几个 HTTP 路由（`/api/peer/*`），每次现写 curl 既容易漏字段
 * 又没法复用。这里把「开批次 / 加一步 / 看进度 / 返工 / 叫停 / 读计划」收成子命令，
 * 参数名与引擎字段一一对应（`service.ts` 的 `AddTaskInput`、`routes/peer.ts` 的校验）。
 *
 * 输出纪律：默认给人看（一行一步）；`--json` 原样输出接口返回，供程序化消费。
 * 出错一律非零退出 + stderr 一行原因（接口 400 的正文就是原因，不吞）。
 */
import process from "node:process";

const USAGE = `用法：node peer.mjs <命令> [参数]

读
  list   --owner <会话id>                          这一批活属于哪个入口会话（聊天页按它取数）
  show   --owner <会话id> [--batch <批次id>]        每一步一行：状态 / 执行 / 耗时 / 派过几次（缺 --batch 就取最近一批）
  plan   --batch <批次id> [--path]                 读任务计划（分工+进度+事件），顺手落盘一份

写
  create --owner-agent <名> --owner-session <会话id> --title <标题> [--spec <共享要求绝对路径>]
  add    --batch <id> --agent <名> --title <标题>
         [--goal <这一步要做什么>] [--accept <验收判据>]
         [--deps <任务id,任务id>] [--session <复用的子会话id>] [--timeout-min <分钟>]
  artifact --batch <id> --task <id> --kind file --path <绝对路径> [--min-bytes <n>]
           --kind text --message-id <该轮回复的 id>   |   --kind link --url <url>
  accept|reject|retry|extend|cancel|abandon --batch <id> --task <id> [--note <一句话>]
  rework --batch <id> --task <id> --note <要改什么> [--agent <换成谁做>]
  spec   --batch <id> [--path <新的共享要求路径>]    共享要求改了 → 版本 +1

全局
  --json     原样输出接口 JSON
  平台地址：PROTO_AGENT_API_BASE > PROTO_AGENT_PORT > 8091（平台会注入，通常不用传）
`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) throw new Error(`无法识别的参数：${token}`);
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

function baseUrl() {
  const explicit = process.env.PROTO_AGENT_API_BASE;
  if (explicit && explicit.trim()) return explicit.trim().replace(/\/+$/, "");
  const port = process.env.PROTO_AGENT_PORT || "8091";
  return `http://127.0.0.1:${port}`;
}

async function call(method, path, body) {
  const response = await fetch(`${baseUrl()}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!response.ok) {
    // 400 的正文就是原因（引擎抛的 Error.message），直接抛出去，不要再包一层「请求失败」。
    const reason = data?.error ?? data?.data?.error ?? data?.message ?? text;
    throw new Error(`${response.status} ${reason}`);
  }
  // 平台成功响应统一包在 `{data: ...}` 里（见 `http.ts`），这里统一拆掉，调用方只看业务体。
  if (data && typeof data === "object" && "data" in data) return data.data;
  return data;
}

function need(flags, key) {
  const value = flags[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少 --${key}`);
  return value.trim();
}

function duration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return sec % 60 ? `${min} 分 ${sec % 60} 秒` : `${min} 分`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

function taskIdOf(flags) {
  return flags.task ?? flags.taskId ?? need(flags, "task");
}

function printRows(batch) {
  const rows = batch.rows ?? [];
  if (!rows.length) {
    console.log("（这一批还没有步骤）");
    return;
  }
  console.log(`${batch.title} · ${batch.doneCount}/${batch.total} 完成${batch.failedCount ? ` · ${batch.failedCount} 未成功` : ""}`);
  rows.forEach((row, index) => {
    const blocked = row.blockedBy ? `  ← 等「${row.blockedBy.title}」` : "";
    const artifact = row.artifact?.path ?? row.artifact?.url ?? (row.artifact?.messageId ? "（回复）" : "");
    const where = artifact ? `  → ${artifact}` : "";
    const fail = row.failureDetail ? `  （${row.failureDetail}）` : "";
    console.log(
      `${index + 1}. ${row.status.padEnd(9)} ${row.agent}  ${duration(row.elapsedMs)}  第${row.attempts}次  ${row.title}${blocked}${where}${fail}`,
    );
    console.log(`   任务 ${row.taskId} · 会话 ${row.peerSessionId}`);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(USAGE);
    return;
  }
  const { command, flags } = parseArgs(argv);
  const json = flags.json === true;
  const batchId = typeof flags.batch === "string" ? flags.batch : "";

  switch (command) {
    case "list": {
      const owner = need(flags, "owner");
      const data = await call("GET", `/api/peer/batches?ownerSessionId=${encodeURIComponent(owner)}`);
      if (json) return console.log(JSON.stringify(data, null, 2));
      const batches = data.batches ?? [];
      if (!batches.length) return console.log("（这个会话没有派过活）");
      for (const batch of batches) {
        console.log(`${batch.id}  ${batch.title}  ${batch.doneCount}/${batch.total}${batch.failedCount ? ` · ${batch.failedCount} 未成功` : ""}  ${batch.createdAt}`);
      }
      return;
    }
    case "get":
    case "show": {
      // 没有「批次详情」路由：详情只能从发起会话那一侧取（`GET /api/peer/batches?ownerSessionId=`），
      // 所以 `show` 要 `--owner`；缺 `--batch` 时取最近一批（和界面口径一致）。
      const owner = need(flags, "owner");
      const data = await call("GET", `/api/peer/batches?ownerSessionId=${encodeURIComponent(owner)}`);
      const batches = data.batches ?? [];
      const picked = batchId ? batches.find((item) => item.id === batchId) : batches.reduce((best, item) => (!best || item.createdAt > best.createdAt ? item : best), null);
      if (!picked) throw new Error(batchId ? `这个会话下没有批次 ${batchId}` : "这个会话没有派过活");
      if (json) return console.log(JSON.stringify(picked, null, 2));
      return printRows(picked);
    }
    case "plan": {
      const data = await call("GET", `/api/peer/batches/${encodeURIComponent(batchId)}/plan`);
      if (json) return console.log(JSON.stringify(data, null, 2));
      if (flags.path === true) return console.log(data.path);
      console.log(`（计划已落盘：${data.path}）\n`);
      return console.log(data.markdown);
    }
    case "brief": {
      // 旧名字：简报已并入计划，等价于 plan。
      const data = await call("GET", `/api/peer/batches/${encodeURIComponent(batchId)}/plan`);
      if (json) return console.log(JSON.stringify(data, null, 2));
      return console.log(data.markdown);
    }
    case "create": {
      const body = {
        ownerAgent: need(flags, "owner-agent"),
        ownerSessionId: need(flags, "owner-session"),
        title: need(flags, "title"),
        ...(typeof flags.spec === "string" ? { specPath: flags.spec } : {}),
      };
      const batch = await call("POST", "/api/peer/batches", body);
      if (json) return console.log(JSON.stringify(batch, null, 2));
      return console.log(`批次 ${batch.id}（${batch.title}）已建；共享要求版本 v${batch.specVersion}`);
    }
    case "add": {
      const body = {
        title: need(flags, "title"),
        agent: need(flags, "agent"),
        ...(typeof flags.session === "string" ? { peerSessionId: flags.session } : {}),
        ...(typeof flags.deps === "string" ? { deps: flags.deps.split(",").map((item) => item.trim()).filter(Boolean) } : {}),
        ...(typeof flags.goal === "string" ? { goal: flags.goal } : {}),
        ...(typeof flags.accept === "string" ? { accept: flags.accept } : {}),
        ...(typeof flags["timeout-min"] === "string" ? { timeoutMs: Math.round(Number(flags["timeout-min"]) * 60000) } : {}),
      };
      const row = await call("POST", `/api/peer/batches/${encodeURIComponent(batchId)}/tasks`, body);
      if (json) return console.log(JSON.stringify(row, null, 2));
      return console.log(
        `${row.status === "queued" ? "已排队（等上游）" : "已派出"}：${row.title} → ${row.agent}\n任务 ${row.taskId} · 会话 ${row.peerSessionId}`,
      );
    }
    case "artifact": {
      const kind = need(flags, "kind");
      const body = {
        kind,
        ...(typeof flags.path === "string" && kind === "file" ? { path: flags.path } : {}),
        ...(typeof flags["message-id"] === "string" && kind === "text" ? { messageId: flags["message-id"] } : {}),
        ...(typeof flags.url === "string" && kind === "link" ? { url: flags.url } : {}),
        ...(typeof flags["min-bytes"] === "string" ? { minBytes: Number(flags["min-bytes"]) } : {}),
      };
      const artifact = await call(
        "POST",
        `/api/peer/batches/${encodeURIComponent(batchId)}/tasks/${encodeURIComponent(taskIdOf(flags))}/artifacts`,
        body,
      );
      if (json) return console.log(JSON.stringify(artifact, null, 2));
      const where = artifact.path ?? artifact.url ?? artifact.messageId;
      return console.log(`${artifact.verified ? "校验通过" : `校验未通过：${artifact.verifyNote}`} · ${where}${artifact.sha256 ? ` · sha256 ${artifact.sha256.slice(0, 12)}` : ""}`);
    }
    case "rework": {
      const body = { note: need(flags, "note"), ...(typeof flags.agent === "string" ? { agent: flags.agent } : {}) };
      const data = await call("POST", `/api/peer/batches/${encodeURIComponent(batchId)}/tasks/${encodeURIComponent(taskIdOf(flags))}/rework`, body);
      if (json) return console.log(JSON.stringify(data, null, 2));
      return console.log(`已返工：${data.row.title} → ${data.row.agent}（连带重做：${data.redone.length ? data.redone.join("、") : "无下游"}）`);
    }
    case "accept":
    case "reject":
    case "retry":
    case "extend":
    case "cancel":
    case "abandon": {
      const body = typeof flags.note === "string" ? { note: flags.note } : undefined;
      const data = await call(
        "POST",
        `/api/peer/batches/${encodeURIComponent(batchId)}/tasks/${encodeURIComponent(taskIdOf(flags))}/${command}`,
        body,
      );
      if (json) return console.log(JSON.stringify(data, null, 2));
      const row = data.row ?? data;
      return console.log(`${command} → ${row.status}${row.title ? ` · ${row.title}` : ""}`);
    }
    case "spec": {
      const data = await call("POST", `/api/peer/batches/${encodeURIComponent(batchId)}/spec`, typeof flags.path === "string" ? { path: flags.path } : {});
      if (json) return console.log(JSON.stringify(data, null, 2));
      return console.log(`共享要求 → v${data.specVersion}${data.specPath ? `：${data.specPath}` : ""}`);
    }
    default:
      throw new Error(`未知命令：${command}（--help 看用法）`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
