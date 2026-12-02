# Platform Known Issues（平台遗留问题）

> 置信度：高 | 来源：平台源码 + 本机运行实测 | 最后更新：2026-10-14

本页记录**已定位但尚未修复**的平台级遗留问题，供后续决策/自进化时取用。

## 1. 可选运行时依赖不持久：claude「激活」会被下次发布清掉

- **现象**：在平台安装目录 `npm i @anthropic-ai/claude-agent-sdk` 后 `claude healthy=true`；跑一次 `platform-dev-release`（打包 → 装 `-dev` → 重启）后，`claude` 又变 `healthy=false`。
- **根因**：
  - 打包脚本 `common/scripts/package.mjs` / `release.mjs` 的 `pruneDeps()` 在 `npm prune --omit=dev` 之外，**按名显式删除** `@anthropic-ai/claude-agent-sdk*`（它是平台唯一的 optionalDependency，自带约 254MB 的 `claude-agent-sdk-linux-x64` 二进制）。
  - `-dev` 是**安装态 payload 目录**（无 `tsconfig.json`），每次部署**整包替换**，手工装进去的依赖一起被覆盖。
  - 平台**没有「激活 / 安装运行时」这一层**：`common/server/routes/runtime.ts` 只有只读的 `GET /api/runtime(_/runtimes)`；适配器 `loadSdk()` 直接从安装目录 `node_modules` 解析；dataRoot 下也没有运行时 deps 目录或「已启用」状态文件。
- **影响**：claude 运行时每次平台升级后必失效。`dsh-sdk` 等同样裸 `import` 的适配器只是碰巧依赖是普通依赖而幸免——缺的是「可选运行时依赖」这一整层机制。
- **结论**：**「激活」≠ 持久**。依赖装在了会被升级删掉的地方，且平台不知道要帮你补装。
- **候选方案**（改平台源码，走 `platform-dev-release`，需单独批准）：
  1. 打包不再按名删 SDK —— 代价：安装包约 +113MB（压缩），磁盘约 +259MB。
  2. 增持久化机制 —— `dataRoot/runtime/deps/` 作为可选运行时依赖安装点，适配器优先从那里解析（`createRequire`），记录「已启用运行时」，启动/升级时自动补装。包体 ~10MB 不变，仅首次启用时下载。
- **当前状态**：**未修，遗留**（本轮未改动任何平台文件）。

## 2. dsh 运行时单回合无超时：模型步骤卡住即无限挂起

- **现象**：dsh 会话在某个 step 上长时间无输出、UI 一直转圈，直到会话被销毁（重启 / 手动停止）才以 `aborted` 结束。
- **实测**：meta-agent 的 5 个 dsh 会话里，4 个正常（回合内最大事件间隔 11–32s），1 个 `b7ca818f` 在 `step/start → assistant/message` 之间**空了 717s（约 12 分钟）**，最终 `turn/end reason={kind: aborted, reason: {kind: disposed}}`。
- **根因**（适配器 `common/engine/runtime/adapters/dsh-sdk.js`）：
  - 回合 watchdog = `timeoutSeconds` = `DEFAULT_TIMEOUT_SECONDS` = **86400s（24 小时）**，等于没有超时。
  - 回合只有收到 `session.status idle` / `turn/end` 才 settle；挂住的回合不 settle → `expectingTurn` 恒为 true，之后每次 `send` 都抛 `Dsh SDK session is busy`，**只能重启平台解除**。
- **放大因素**：
  - dsh 每个会话常驻一个完整 harness 子进程（约 150MB、约 11 线程），启动要加载约 180 个插件 + 重建 profile 约 187 个 junction；实测冷启动约 10s、热启动 1.5–2.5s，握手超时设为 120s（允许重试一次）。
  - 适配器 `DEFAULT_IDLE_SECONDS = 300`：空闲 5 分钟回收 harness，下一条消息再付一次冷启动。
  - 本机内存 27/31GB 已用、可用仅 3.8GB；模型调用统一走本地代理 `127.0.0.1:1083`——代理或上游一慢就直接表现为「卡住」。
- **当前状态**：**未修，遗留**（观察中）。

## 3. 空回复被当成「完成」——用户看到的就是没反应

- **现象**：用户发指令后 Agent 不回复，平台把这一轮记成 `completed`。用户只能再发一句「hello？」才拿到回答。
- **实测**：`自开发agent` 会话 `e3774256`，用户「ok, 开干」之后紧跟着一条 **`text` 为空、`status=completed` 的 assistant 消息**；下一条 user 消息是「hello？」。
- **根因**：平台没有「空输出」守卫。检索 `dist/common/engine/session/` 与 `adapters/pi-sdk.js`、`adapters/dsh-sdk.js`，没有任何对 `agent_completed` 空 content 的检测；适配器在模型返回空内容时照样 emit `agent_completed`（content 为空）。
- **当前状态**：**未修，遗留**。建议：`agent_completed` 且 content 为空时改为可重试的失败，或明确报「模型返回空内容」。

## 4. 模型网关不稳 + 平台对重试/挂起无感知、无兜底

- **现象**：回合长时间无输出、无提示；有时重试若干次后直接失败。
- **实测**（`自开发agent` 的 dsh 会话）：
  - `8c47dea9`：23 次 `assistant/attempt` **全部是 0-token 空响应**，触发 22 次 `llm/retry-started`；turn 4 以 `Connection error. TRANSPORT` 结束。
  - `55f0afc0`：step 8 从 `step/start` 到首个 `assistant/attempt` **间隔 845s（约 14 分钟）**。
  - `7c4cb21a`：连续 5 次重试后以 `Connection error. TRANSPORT` 失败。
- **根因（平台侧）**：dsh 适配器 `onSessionEvent` 只映射 `assistant/message` / `assistant/chunk` / `tool/*` / `turn/end`，**没有映射 `assistant/attempt` / `llm/retry-started`** → 重试期间 UI 零反馈；回合 watchdog = `DEFAULT_TIMEOUT_SECONDS` = 86400s，等于不兜底（同 §2）。
- **说明**：网关是第三方（connection 走 `api.commandcode.ai` + 本地代理 `127.0.0.1:1083`），不稳是外部因素；但**不感知、不提示、不超时**是平台问题。
- **当前状态**：**未修，遗留**。建议：把 `llm/retry-started` 映射成可展示的「重试中」事件，并给回合加一个真正的上限。

## 5. 部署重启会打断所有在跑的回合，恢复保留 `active + failed` 的组合与合成文案

- **现象**：每次 `platform-dev-release` / 重启，在跑的任务被就地掐断。
- **实测**：`自开发agent` 的 `eccc4fb3`、`5d31f5b5` 都是 `status=active, executionStatus=failed`；assistant 消息要么是平台合成文案「（本轮被服务器重启打断，未产出正式回复…）」，要么只剩半句（`I'll start by reading the task file.`，`status=cancelled`）。日志里 `Recovered N session(s) interrupted by a server restart` 反复出现（数十次）。
- **根因**：`recoverStaleExecutions()` → `settleStaleExecution()` 会把 `executionStatus` 置 `failed`、把发起该轮的 user 消息标 `failed`、把残留草稿写成 `status=cancelled` 的 assistant 消息，但**不改 `status`**（仍是 `active`）。这是设计内行为，但对用户不透明。
- **当前状态**：**观察项**（非纯 bug）。真正要问的是：能不能让部署不掐断在跑的任务。

## 6. 失效的模型连接被反复探测、刷日志

- **现象**：日志里反复出现 `Pi SDK model discovery failed for CC-Switch … HTTP 404` 与 `Xiaomi MiMo … HTTP 401`，每次列模型都重试一遍，无退避、无抑制。
- **来源**：`dist/common/engine/runtime/model-catalog.js` 的模型发现直接抛错，由调用方逐次重试。
- **当前状态**：**未修，遗留**（低危）。建议：对已知失效连接做短期抑制/退避，或允许用户在连接上标「停用」。

## 附：全局会话状态分布（2026-10-14 快照）

- 扫描所有 Agent 的 `sessions/*.json`：`(active, succeeded)` 75、`(active, failed)` 15、`(aborted, cancelled)` 4、`(active, idle)` 4、`(active, running)` 2。
- `status`（会话生命周期）与 `executionStatus`（最近一轮结果）是两个维度；UI 若不区分，会出现「显示活跃、实际这轮已失败」的观感。
