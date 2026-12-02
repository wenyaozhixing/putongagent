# 平台操作地图（答疑 / 代用户操作）

> 置信度：高（入口来自 CLI `--help` 实测与运行态路径）| 最后更新：2026-11-10
> 用途：用户问「这平台能干什么 / 这个怎么弄」先看这里；这里没有的按末节现查，不凭记忆答。

## 一句话能力

Agent = 一个工作区目录（`agent.md` + `skills/` + `knowledge/` + `workflows/` + `memory/` + `sessions/`，git 管理）。平台负责建 / 管 Agent、跑会话、接运行时、跑 Workflow、跨 Agent 派活；具体活由各 Agent 自己干。

## 常见问题 → 入口

| 用户问 / 想干 | 怎么做 |
|---|---|
| 新建一个 Agent | `create-agent` 技能：先出计划 → 用户认可 → `POST /api/agents`（资产引用）或 `POST /api/agents/<源>/fork`（复制一份） |
| Agent 不动了 / 报错 | `project-troubleshoot`（先复现、看日志）→ `project-ops`（启停、状态） |
| 某个运行时（Claude / DSH / opencode）用不了 | `runtime-ops`：装包 / 探契约 / 填路径，最后用平台真实探测复验 |
| 定时任务（每天 / 稍后让它做某事） | `schedule.js`（`schedule-ops`） |
| 后台长任务跑到哪了 | `job.js list --agent <名字>`；日志在 `runtime/jobs/<id>.log` |
| 备份 / 换机 / 装砸了回滚 | `agents.js export` / `import`（`backup-ops`） |
| 升到新版后本机要做的迁移 | `agents.js guide` 查 → `guide show <版本>` → 做完 `guide done <版本> --note "..."` |
| 某个 Agent 落后模板了 | `agents.js audit`（纯读）→ `upgrade <名字>`（只升先天）→ `merge <名字> --apply`（后天三方合并） |
| 给另一个 Agent 派活、要进度与返工 | `peer-collab`（底层 `dispatch-agent` 的 `dispatch.mjs`） |
| 把全部 Agent 升到模板最新 | `self-upgrade`（`upgrade --all`） |
| 改 Agent 显示名 | `POST /api/agent-ui/agents/<身份名>` body `{"displayName":"新名字"}`；身份名（目录名）不变 |
| 市场：作者上架 / 用户装 Agent | 市场页（`/api/market*`）；作者链路在 `hub` |

## 平台分层（讲给用户时用这套词）

- 资产：`agent.md`（人设与规则）、`skills/`、`knowledge/`、`workflows/`、`memory/`、`sessions/`
- 运行态：Runtime Adapter（Pi / DSH / opencode / Codex / Claude），一个会话绑一个运行时
- 共享池 `shared-pool`：全平台一份的 `gene.md` 与公共 skills / knowledge / workflows / scripts；Agent 默认引用，本地同名覆盖
- 数据根：`/home/ylb/.local/share/proto-agent`（`agents/`、`runtime/`、`shared-pool/`、`upgrade-guides/`）

## 边界（最容易答错的地方）

- 平台源码 / 打包 / 部署归开发 Agent（`自开发agent`）：我不改源码、不擅自重启服务；要重启先告诉用户，走 `POST /api/sessions/<id>/restart`。
- 界面端口：源码检出缺省 8091（运行时以 `listen.json` 为准），Vite dev 8092。

## 这里没有的怎么查（不凭记忆）

1. CLI 子命令：`node <平台根>/dist/common/server/cli/<agents|job|schedule|workflow|groups>.js --help`
2. HTTP 路由：平台源码树 `rg -n "\.(get|post|put|delete)\(" common/server/routes/`
3. 设计细节：源码树 `docs/`
4. 答出新结论 → 补进本文件或新增条目，并在 `knowledge/wiki/wiki_index.md` 记一行
