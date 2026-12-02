---
name: project-ops
version: 1.0.1
category: ops
level: L1
description: Proto-Agent 平台项目运维：服务启停、状态检查、日志查看、配置管理、健康检查。用于日常维护和管理平台服务。
inputs:
  - action (status|restart|logs|health|config；start/stop 只对平台源码检出可用)
  - target (api|ui|all, 可选, 默认 all)
outputs:
  - 服务状态信息
  - 日志内容
  - 配置信息
dependencies:
  - Node.js 运行环境
  - npm
next_skills:
  - project-troubleshoot
---

# Skill: Project Operations

## 1. Purpose

提供 Proto-Agent 平台的日常运维操作：服务启停、状态检查、日志查看、配置管理。

## 2. Scope

负责：
- 服务启停管理（API + UI）
- 状态检查和健康检查
- 日志查看和分析
- 配置文件管理
- 端口和进程管理

不负责：
- 代码修改和调试（见 project-troubleshoot）
- Agent 资产管理（见 skill-ops）
- Runtime 配置变更（见 runtime-configuration.md）

## 3. When to Use

- 需要启动、停止或重启平台服务
- 需要检查服务运行状态
- 需要查看服务日志
- 需要验证服务健康状态
- 需要管理端口和进程

## 4. Inputs

| 参数 | 必需 | 说明 |
|------|------|------|
| action | 是 | start / stop / restart / status / logs / health / config |
| target | 否 | api / ui / all（默认 all） |

## 5. Outputs

结构化状态信息，包含：
- 服务状态（running/stopped）
- PID 信息
- 健康检查结果
- 日志内容（最近 N 行）

## 6. Core Principles

1. **最小操作**：只做必要的操作，不做无关重构
2. **可验证**：每次操作后验证结果
3. **安全优先**：避免误杀进程，避免端口冲突
4. **日志导向**：问题先看日志，不猜

## 7. Knowledge

运维相关知识见 `knowledge/wiki/platform/` 目录：
- `service-deployment.md` — 部署和启停
- `troubleshooting.md` — 常见问题
- `runtime-configuration.md` — 运行时配置

## 8. Thinking Framework

```text
用户需求
  ↓
识别操作类型（start/stop/restart/status/logs/health/config）
  ↓
检查当前状态
  ↓
执行操作
  ↓
验证结果
  ↓
报告
```

## 9. Process

> **先定位平台，别猜路径。** 我的 cwd 是自己的 Agent 工作区（`<数据根>/agents/<名字>`），这里**没有** `common/`——`node common/scripts/server.mjs …` 只在平台源码检出成立，照抄必然 `Cannot find module`。
> 平台每轮把真实地址注入环境变量 `PROTO_AGENT_API_BASE`；桌面版 `API_PORT=0`，真端口只写在 `<数据根>/runtime/listen.json`。所以一律先解析它，不要写死端口：

```bash
BASE="${PROTO_AGENT_API_BASE:-$(node -e 'const fs=require("fs"),p=require("path");const r=process.env.PROTO_AGENT_HOME||p.join(require("os").homedir(),".local/share/proto-agent");try{const j=JSON.parse(fs.readFileSync(p.join(r,"runtime","listen.json"),"utf8"));console.log("http://127.0.0.1:"+j.port)}catch{}')}"
```

### 9.1 服务状态检查

```bash
curl -s "$BASE/api/health"                 # 有响应即活着
curl -s "$BASE/api/runtime" | head -c 200  # 运行时与端口实况
```

`$BASE` 解析为空 = 平台没起、或拿不到它的环境：先问用户「平台开着吗」，不要自己满世界摸端口。

### 9.2 启动服务

**起进程不是我这一侧的动作**：安装态由桌面应用/服务管理器拉起，我另起一个会撞同一份数据根。请用户启动应用即可。
只有**平台源码检出**（我的开发机）才用下面这条，且必须在检出根执行：

```bash
cd <平台源码根> && node common/scripts/server.mjs start   # npm start 是它的别名
```

### 9.3 重启 / 停止服务

重启**不要杀进程**：先在本轮回复里告诉用户「正在重启」，再请求平台在本轮结束后重启并回到本会话续跑：

```bash
curl -s -X POST -H 'content-type: application/json' -d '{"reason":"<原因>"}' \
  "$BASE/api/sessions/<会话id>/restart"
```

停止服务 = 让用户关掉应用；我不主动执行。源码检出下查启停状态：`cd <平台源码根> && node common/scripts/server.mjs status`。

### 9.4 查看日志

日志在平台状态目录，不在 Agent 工作区、也不在仓库 `.run/`：

```bash
tail -50 ~/.local/state/proto-agent/logs/api.log     # 实时跟：tail -f
tail -f ~/.local/state/proto-agent/logs/api.log
```

按 5MB 轮转（`api.log.1`…`.3`）；API 的 pid 见 `<数据根>/runtime/listen.json` 的 `pid`。
`.run/api.log`、`$XDG_RUNTIME_DIR/proto-agent/api.pid` 是旧脚本遗留、已不再写入——按它们查必然空。

### 9.5 配置查看

```bash
# 端口：不猜，读 listen.json 或接口
cat "${PROTO_AGENT_HOME:-$HOME/.local/share/proto-agent}/runtime/listen.json"
curl -s "$BASE/api/runtime" | head -c 400

# 模型连接
cat "${PROTO_AGENT_HOME:-$HOME/.local/share/proto-agent}/runtime/model-connections.json" | head -20
```

## 10. Decision Rules

| 情况 | 处理 |
|------|------|
| 服务已运行 + 请求 start | 提示已运行，不重复启动 |
| 服务未运行 + 请求 stop | 提示未运行，不报错 |
| 端口被占用 | 先查占用进程，询问是否杀掉 |
| 健康检查失败 | 查看日志，转 troubleshoot |
| PID 文件存在但进程不存在 | 清理 PID 文件 |

## 11. Constraints

- 不修改代码文件
- 不修改 Agent 资产
- 不修改 .agent/ 目录
- 不对外暴露服务（只绑 127.0.0.1）

## 12. Quality Criteria

- 服务启动后 30s 内可访问
- 健康检查返回 200
- 日志无 ERROR 级别输出
- 状态检查准确反映实际进程状态
