# Common Troubleshooting Patterns

> 置信度：高 | 来源：CLAUDE.md 已知坑 + 代码分析 | 最后更新：2026-09

## 服务启动问题

### 问题：端口被占用

```bash
# 端口不写死：真端口只写在 <数据根>/runtime/listen.json（桌面版 API_PORT=0，随机）
DATA="${PROTO_AGENT_HOME:-$HOME/.local/share/proto-agent}"
lsof -i :$(jq -r .port "$DATA/runtime/listen.json")
lsof -i :8092          # 只有 Vite dev server 固定 8092

# 杀掉占用进程（先确认那是本平台的孤儿，不是别的服务）
kill $(lsof -t -i :$(jq -r .port "$DATA/runtime/listen.json"))
```

### 问题：node_modules 缺失

```bash
npm install
npm --prefix common/ui install
npm run build
```

### 问题：TypeScript 编译失败

```bash
npm run typecheck   # 只检查不输出
npm run build       # 编译到 dist/
```

## 运行时问题

### 问题：session is busy

原因：上一轮执行还没结束就发了新消息。

解决：等上一轮完成，或 abort 当前执行。

### 问题：Runtime Session 重建

症状：切换 model / provider / permissions 后，session 行为异常。

原因：切 runtime / model / permissions 都会清掉 `runtimeSessionId`，下次 send 时重建。

解决：正常行为，重建会注入投影过的 context。

### 问题：Agent 看不到新 skill

症状：新增或修改了 skill，但 Agent 没反应。

原因：`agent.md` / `skills/` 变更在**下一轮**才生效（平台指纹比对触发 runtime session 重建）。

解决：新开一个会话，或等当前会话的下一轮。

## 已知坑

| 问题 | 位置 | 说明 |
|------|------|------|
| merge conflict 标记未解决 | `README.md:79-82` | 历史遗留 |
| meta-agent 路径过时 | `README.md` + 历史版本 | 把 meta-agent 写成 `agents/meta-agent/` |
| UI 打不开（空白 / 404） | `common/ui/dist` | UI 由 API **同端口**从 `common/ui/dist` 发出；目录缺失=没构建（`npm run build`），不是「静态资源没有人提供」 |
| .gitignore 覆盖 | 根目录 | `dist/` `node_modules/` `/runtime/` `/agents/` `sessions/` `.run/` |

## 测试问题

### 问题：测试失败但代码没改

检查：是否有 flaky test。较慢/易 flaky 的测试：
- `agent.test.ts`（真跑 git）
- `storage.test.ts`（真跑 git）
- `runtime.test.ts`（真起 Node 进程 + 轮询）
- `runtime-pi.test.ts`、`runtime-dsh-sdk.test.ts`（时序敏感）

### 问题：单个测试文件运行

```bash
npx vitest run tests/session.test.ts
npx vitest run -t "rejects malformed JSON"
```

## 文件沙箱问题

症状：写文件报 `权限不够` 或 `sandbox: file access denied`。

原因：DSH 文件沙箱限制。会话工作区外的写入被拦截。

解决：
1. 在会话工作区内操作
2. 或手动执行安装脚本
3. 或在有审批通道的会话中提权
