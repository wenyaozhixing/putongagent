# Service Deployment & Management

> 置信度：高 | 来源：scripts/ + server/ | 最后更新：2026-11
>
> **读者分两种，命令不通用**：本文的 `node common/scripts/server.mjs …` 只对**平台源码检出**成立（cwd 必须是检出根）。Agent 工作区在数据根下、没有 `common/`，agent 要定位/重启平台一律走 `PROTO_AGENT_API_BASE`（缺省读 `<数据根>/runtime/listen.json`）。

## 前置条件

```bash
cd <仓库检出的根目录>
npm install                        # 安装服务端依赖
npm --prefix common/ui install     # 安装 UI 依赖（UI 在 common/ui，根目录没有 ui/）
npm run build                      # tsc 编译到 dist/ + 构建 UI 到 common/ui/dist（common/scripts/build-ui.mjs）
```

## 启停方式

### 方式一：前台运行（开发调试）

```bash
# 一条命令起全部：先构建（含 UI），再前台起 API——UI 由 API 同端口提供，不需要第二个终端
npm run serve

# 只起 API（前台，Ctrl-C 退出）；前提是 common/ui/dist 已构建（npm run build）
npm run api

# 只在改前端、要热更新时才另起 Vite dev server（8092，/api 代理到 $API_PORT，源码检出缺省 8091）
npm --prefix common/ui run dev
```

> `npm start` 不是前台：它等于 `node common/scripts/server.mjs start`（守护进程，见方式二）。

### 方式二：守护进程（推荐）

> 以下四条都在**平台源码检出根**执行（`npm start` 系列是别名）。安装态没有 `common/scripts/`，由桌面应用/服务管理器拉起。

```bash
node common/scripts/server.mjs start     # 启动 API（UI 由 API 托管）
node common/scripts/server.mjs stop      # 停止
node common/scripts/server.mjs restart   # 重启
node common/scripts/server.mjs status    # 查看状态
# 别名：npm start / npm stop / npm restart / npm status
# common/scripts/server.sh 存在，但只是 server.mjs 的薄壳（api 仍归 server.mjs，另起 vite dev server）；不带 common/ 的 scripts/server.sh 没有（写它会 127）
```

API 的 PID 和日志不在仓库里（仓库内 `.run/` 只在用 `common/scripts/server.sh` 时放 vite dev server 的 `ui.pid`/`ui.log`；旧的 `api.pid`/`api.log` 已不再写入）：

```text
$XDG_RUNTIME_DIR/proto-agent/api.pid          # 缺省 /run/user/<uid>/proto-agent/api.pid
~/.local/state/proto-agent/logs/api.log       # 5MB 轮转：api.log.1 … .3
```

## 端口配置

| 服务 | 默认端口 | 环境变量 / 说明 |
|------|---------|---------|
| API | 8091（**仅源码检出的缺省**） | `API_PORT`（`common/server/platform.ts:88`）；`API_PORT=0` 时端口随机，真端口只写 `<数据根>/runtime/listen.json` |
| Web UI（由 API **同端口**从 `common/ui/dist` 发出） | 同上 | 跟随 `API_PORT`；只改目录用 `UI_DIST_DIR` |
| Vite dev server（只在改前端时手动起） | 8092 | 端口在 `common/ui/vite.config.ts:62` 写死 8092（旧脚本 `common/scripts/server.sh` 用 `--port $UI_PORT` 覆盖它）；`UI_PORT` 另被 API 的跨源白名单读（`common/server/http.ts:150`，缺省 8092） |

## 健康检查

```bash
# 先定位平台（平台注入的 PROTO_AGENT_API_BASE 最稳；桌面版端口随机，别猜）
BASE="${PROTO_AGENT_API_BASE:-http://127.0.0.1:$(jq -r .port "${PROTO_AGENT_HOME:-$HOME/.local/share/proto-agent}/runtime/listen.json")}"

# API 健康检查
curl -s "$BASE/api/runtime"

# UI 健康检查（与 API 同端口；只在另起了 Vite dev server 时才是 8092）
curl -s "$BASE/"
```

## 常见运维操作

```bash
# 查看运行状态（源码检出根执行）
node common/scripts/server.mjs status

# 查看 API 日志
tail -f ~/.local/state/proto-agent/logs/api.log

# 停止（内部按 pid 文件发 SIGTERM，别手工 kill）
node common/scripts/server.mjs stop
```

## 注意事项

- `./start.sh` 是根目录的交互式启动器（起服务并开浏览器）；脚本化启停用 `node common/scripts/server.mjs start|stop|restart|status`（**仅源码检出**）
- Agent 侧没有起停权：重启走 `POST $PROTO_AGENT_API_BASE/api/sessions/<id>/restart`（平台在本轮结束后重启并续跑），不要 kill 进程
- UI 与 API **同端口**提供：`common/server/static.ts` 把 `GET /`、`/assets/*` 从 `common/ui/dist` 发出去（目录取自 `common/server/main.ts:122` 的 `uiDir`）；UI 没构建时静态层自动缺席、只剩 API。Vite dev server（8092）只用于纯前端迭代。口径以 `CLAUDE.md`「已知坑」为准，别再写成「UI 只能靠 Vite 提供」
- 服务绑定 `127.0.0.1`，没有鉴权，CORS 全开——不要当成可对外的服务
