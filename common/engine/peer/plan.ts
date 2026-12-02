/**
 * 任务计划（plan.md）：**这一件事谁做什么、做到哪一步、交了什么**，一页看完，人人可读。
 *
 * 为什么叫「计划」而不是「简报」：它同时在两处使用——
 * ① **开工前**：分工（每步谁做、依赖谁、交什么、什么算做完），先写清再派活，防止各干各的；
 * ② **进展中与返工后**：进度、产物指纹、事件流水、返工记录，谁都能照着它接活或重做。
 * 只做事后记录的话，它就是一份读不出下一步该干什么的档案；只做开工计划的话，它第一天就过期。
 *
 * 纪律：只写事实。方法一栏来自该步子 Agent 自己最后一条回复（拿不到就留空，不代它总结）；
 * 产物写绝对路径 + 内容指纹 + 校验结论（校验不过就照实说不通过）。
 */
import type { PeerBatch, PeerEvent } from "./model.js";
import type { PeerBatchView, PeerRow } from "./derive.js";

export interface PlanInput {
  batch: PeerBatch;
  view: PeerBatchView;
  /** taskId → 该步子 Agent 最后一条回复（方法/结论原文）。 */
  methods?: Map<string, string>;
  generatedAt?: Date;
}

/** 方法一栏截断长度：够看出它怎么做的，又不至于让计划变成一封长邮件。 */
const METHOD_LIMIT = 500;

export function clock(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return sec % 60 ? `${min} 分 ${sec % 60} 秒` : `${min} 分`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

/** 「方法」压成一段：去掉多余空行，超长截断并标明还有多少字没放进来。 */
function squeeze(text: string): string {
  const cleaned = text.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
  if (cleaned.length <= METHOD_LIMIT) return cleaned;
  return `${cleaned.slice(0, METHOD_LIMIT)}…（原文还有 ${cleaned.length - METHOD_LIMIT} 字）`;
}

function artifactCell(row: PeerRow): string {
  const artifact = row.artifact;
  if (!artifact) return "—";
  const where = artifact.kind === "file" ? artifact.path ?? "" : artifact.kind === "link" ? artifact.url ?? "" : `回复消息 ${artifact.messageId ?? ""}`;
  const fingerprint = artifact.sha256 ? `，sha256 ${artifact.sha256.slice(0, 12)}` : "";
  const size = typeof artifact.bytes === "number" ? `，${formatBytes(artifact.bytes)}` : "";
  return `${where}${fingerprint}${size}${artifact.verified ? "（校验通过）" : `（未通过：${artifact.verifyNote || "未知"}）`}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 「交什么」一列只说一件事：**真的交了什么**（绝对路径 + 指纹 + 校验结论）。
 *
 * 以前没产物时把这一步的目标整段贴进来，同一列就有了两种意思：这一行是「要做的事」，下一行是
 * 「交了的文件」。目标在下面的「进度」里已经有了，这里是清单，不是描述。
 */
function deliverableCell(row: PeerRow): string {
  if (row.artifact) return artifactCell(row);
  return "—（未交付）";
}

/** 状态列写人话：表是给人读的，`noOutput` 这种内部码只该出现在 JSON 里。 */
const STATUS_TEXT: Record<string, string> = {
  queued: "排队中",
  pending: "待派发",
  running: "进行中",
  review: "待验收",
  done: "完成",
  stale: "按旧版要求做的",
  rejected: "已打回",
  failed: "失败",
  expired: "超时",
  noOutput: "没留产物",
  stuck: "需处理",
  cancelled: "已停止",
  sessionGone: "会话不在",
};

function statusText(status: string): string {
  return STATUS_TEXT[status] ?? status;
}

function eventLine(event: PeerEvent): string {
  return `- ${clock(event.at)} · ${event.text}`;
}

export function renderPlan(input: PlanInput): string {
  const { batch, view } = input;
  const methods = input.methods ?? new Map<string, string>();
  const byId = new Map(batch.tasks.map((task) => [task.id, task]));
  const titleOf = (id: string): string => byId.get(id)?.title ?? id;
  const out: string[] = [];

  out.push(`# 任务计划 · ${batch.title}`, "");
  out.push(
    `发起：${batch.ownerAgent} ｜ 更新：${clock((input.generatedAt ?? new Date()).toISOString())} ｜ 进度：${view.doneCount}/${view.total}` +
      (view.failedCount ? ` ｜ 未成功：${view.failedCount}` : ""),
  );
  if (batch.specPath) out.push(`共享要求：\`${batch.specPath}\`（v${batch.specVersion}）`);
  out.push("");
  out.push("> 每个参与这一步的 Agent 都读这一份：照「分工」里自己那条做，上游产物直接用、不要重做；");
  out.push("> 做完把产物登记到这批活里（登记命令见派活消息），平台校验通过才算这一步做完。");

  out.push("", "## 分工", "");
  out.push("| # | 步骤 | 执行 | 依赖 | 交什么 | 验收判据 | 状态 | 耗时 | 派过 |");
  out.push("|---|---|---|---|---|---|---|---|---|");
  view.rows.forEach((row, index) => {
    const task = byId.get(row.taskId);
    const deps = task?.deps.length ? task.deps.map(titleOf).join("、") : "—";
    out.push(
      `| ${index + 1} | ${row.title} | ${row.agent} | ${deps} | ${deliverableCell(row)} | ${task?.accept ?? "—"} | ${statusText(row.status)} | ${duration(row.elapsedMs)} | ${row.attempts} 次 |`,
    );
  });

  out.push("", "## 进度", "");
  view.rows.forEach((row, index) => {
    const task = byId.get(row.taskId);
    out.push(`### ${index + 1}. ${row.title}`, "");
    out.push(`- 执行：\`${row.agent}\`（会话 \`${task?.peerSessionId ?? "未知"}\`）`);
    out.push(`- 状态：${statusText(row.status)} ｜ 耗时 ${duration(row.elapsedMs)} ｜ 派过 ${row.attempts} 次 ｜ 返工 ${row.rework} 次`);
    if (row.blockedBy) out.push(`- 等上游：${row.blockedBy.title}`);
    if (task?.goal) out.push(`- 要做的事：${task.goal}`);
    if (task?.accept) out.push(`- 验收判据：${task.accept}`);
    if (task?.deps.length) out.push(`- 上游：${task.deps.map(titleOf).join("、")}`);
    out.push(`- 产物：${artifactCell(row)}`);
    if (row.failureDetail) out.push(`- 失败原因：${row.failureDetail}`);
    if (row.rejectNote) out.push(`- 返工要求：${row.rejectNote}`);
    const method = methods.get(row.taskId);
    if (method?.trim()) out.push("", "方法与结论（该 Agent 原话）：", "", `> ${squeeze(method).replace(/\n/g, "\n> ")}`);
    out.push("");
  });

  const reworked = view.rows.filter((row) => row.rejectNote || row.rework > 0);
  if (reworked.length) {
    out.push("## 返工记录", "");
    for (const row of reworked) {
      const task = byId.get(row.taskId);
      out.push(`- ${row.title}（${row.agent}，返工 ${row.rework} 次）：${row.rejectNote ?? "未写要求"}`);
      if (task?.reworkDownstream?.length) out.push(`  - 连带作废并重做：${task.reworkDownstream.join("、")}`);
    }
    out.push("");
  }

  const events = batch.events ?? [];
  if (events.length) {
    out.push("## 事件流水", "");
    for (const event of events.slice(-40)) out.push(eventLine(event));
    out.push("");
  }

  out.push("## 规则", "");
  out.push("- 返工只重做被点的那一步**和它的下游**；上游产物原样复用，不重跑。");
  out.push("- 返工必须带一句「要改什么」，这句话会原样进给子 Agent；不说清就等于让它再赌一次。");
  out.push("- 换了执行人的步骤会用新会话，旧会话留作档案，产物路径不变（覆盖写入）。");
  out.push("- 产物按内容指纹认，不按修改时间认：把旧文件拷进这一步的路径不会让它变成「新交付」。");
  return `${out.join("\n")}\n`;
}

/** 计划文件放哪：跟共享要求同一目录（那是这批活的资料堆），没有就落到 runtime 下单独一份。 */
export function planPathFor(batch: PeerBatch, runtimeRoot: string): string {
  if (batch.specPath) return `${batch.specPath.replace(/[\\/][^\\/]+$/, "")}/plan.md`;
  return `${runtimeRoot}/peer-plans/${batch.id}.md`;
}
