# Development Workflow Guide

> 置信度：高 | 来源：CLAUDE.md + 代码规范 | 最后更新：2026-09

## 开发环境搭建

```bash
# 1. 克隆仓库
git clone <repo-url> proto-agent
cd proto-agent

# 2. 安装依赖
npm install
npm --prefix common/ui install

# 3. 编译
npm run build

# 4. 启动开发服务器
node common/scripts/server.mjs start   # 平台源码根执行；common/scripts/server.sh 只是它的薄壳
# 地址不写死：API 用 $PROTO_AGENT_API_BASE（缺省读 <数据根>/runtime/listen.json），UI 与 API 同端口
# 只有 Vite dev server 是 8092
```

## 常用命令

| 命令 | 说明 |
|------|------|
| `npm run build` | tsc 编译到 dist/ |
| `npm run typecheck` | 只检查类型不输出 |
| `npm test` | vitest run（全部） |
| `npm run test:watch` | vitest watch 模式 |
| `npm run api` | 先 build 再跑 API（前台） |
| `npm start` | = scripts/start.sh，前台只跑 API |

## 代码分层

| 层 | 路径 | 职责 |
|---|---|---|
| engine/ | 核心逻辑 | Agent/Session/Runtime/Workflow/Knowledge/Storage |
| server/ | HTTP API | 路由、响应、SSE |
| ui/ | Web UI | Vite dev server |
| tests/ | 测试 | vitest |
| meta-agent/ | 元 Agent | 平台资产 |
| agents/ | 用户 Agent | 各自独立 git |

## 开发原则

1. **改平台代码不碰 agents/**：`agents/` 下的东西不属于平台仓库
2. **依赖方向**：`server → agent / session / runtime → workflow / knowledge / storage`
3. **手写路由**：`server/router.ts`，没有框架
4. **测试不联网**：不需要 API key，runtime adapter 对假可执行文件测
5. **没有 vitest 配置文件**：走默认 glob `**/*.test.ts`

## 新增 Runtime Provider

最短路径：
1. 在 `engine/runtime/` 下创建 adapter
2. 实现 `RuntimeAdapter` 接口
3. 在 `engine/runtime/provider-api.ts` 的 `defineProvider()` + `registerProvider()` 注册

详细指南：`docs/runtime-provider-guide.md`

## Workflow 开发

Workflow 文件格式：`workflows/<name>/workflow.yaml`，**新流程一律 `spec: 3`**（0.1.108 起）：

```yaml
spec: 3
name: <workflow-name>
description: …
writeset: human            # human = 只有人批能定提交范围；panel = 评审通过即签写集
units:
  - id: <unit-id>
    run: <命令> | skill: <skill名> | workflow: <子流程> | parallel: [ … ]
    outputs: [<产出文件>]   # skill 节点必填，平台逐个核
    judge: exit | ai | panel | human
    criteria: <判据名>      # 仅 judge: ai，来自判据库
    branch: { pass: <节点|done>, fail: <节点> }
```

- 动作只有 2 种、判定只有 4 种；写错键、`skill` 缺 `outputs`、`platform check` 名字不存在，**加载期就报错**（不再静默降级成模型自判）。
- 平台自带 `platform check / commit / rollback` 三条命令；检查名、判据名都有固定清单。
- 提交 ⊆ 写集、历史只追加、定义改动即作废、失败即回退：这四件事由引擎做，不写进 YAML。
- 旧方言（没有 `spec`）仍被支持但只读兼容，映射表见 `skills/workflow-ops/SKILL.md` 第 8 节。

设计与用法：`knowledge/wiki/workflow/workflow-model.md`、`skills/workflow-ops/SKILL.md`

## Skill 开发

参考：`meta-agent/skills/_spec/`

- `SKILL_SPEC.md`：十维质量标准
- `SKILL_TEMPLATE.md`：标准模板
- `VERSIONING.md`：语义化版本
- `QUALITY_CHECKLIST.md`：质量检查清单

## Git 工作流

- 平台代码：平台仓库自有 git 管理
- 用户 Agent：各自独立 git，被 `.gitignore` 排除
- meta-agent：被平台仓库 track

## 测试

```bash
# 全部测试
npm test

# 单个文件
npx vitest run tests/session.test.ts

# 按用例名
npx vitest run -t "rejects malformed JSON"

# watch 模式
npm run test:watch
```

注意事项：
- 没有 unit / integration 目录划分，平铺在 tests/
- 没有共享 fixture 目录，每个文件自己建 mkdtemp
- 较慢/flaky 的测试：agent.test.ts, storage.test.ts, runtime.test.ts, runtime-pi.test.ts, runtime-dsh-sdk.test.ts
