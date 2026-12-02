# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 这是什么

可自进化的多 Agent 平台。核心理念：**Agent = 一个 Workspace 目录**。平台只提供执行设施（多 Agent 管理 / Runtime / Workflow Engine / Knowledge / Session / Git），不替 Agent 编排任务、不选 Skill、不做中央 Planner。

```text
agent.md   → 系统提示词（我是谁、遵守什么规则）
skills/    → 会什么
knowledge/ → 知道什么
workflows/ → 怎么做
```

平台没有数据库、没有进化状态机、没有 Benchmark 服务。"进化"就是 Agent 拿到人类批准后修改自己这四类资产，由 Git 记录版本。

## 命令

```bash
common/scripts/install.sh   # 安装依赖（server + ui）；改了 package.json 后重新运行

npm run build        # tsc（→ dist/common）+ vite build（→ common/ui/dist）
npm run typecheck    # tsc --noEmit
npm test             # vitest run（全部）
npm run test:watch

npx vitest run common/tests/session.test.ts  # 单个测试文件
npx vitest run -t "rejects malformed JSON"   # 按用例名

npm run api          # 只编译后端再前台跑（8091，仅 API）
npm run serve        # 构建前后端 + 单端口同源服务（8091 同时给 UI 与 API）
npm start            # = node common/scripts/server.mjs start（守护进程，跨平台）
npm stop / npm status / npm restart
node common/scripts/package.mjs --out release/payload   # 组装可运行的 payload
```

`common/scripts/start.sh` 只起 API 且前台；要 API + UI 一起用 `common/scripts/server.sh`。这些 `*.sh` 只在 POSIX（Linux/macOS）；跨平台一律用 `server.mjs`。API 的 PID / 日志在 XDG（`$XDG_RUNTIME_DIR/proto-agent/api.pid`、`~/.local/state/proto-agent/logs/api.log`）；`server.sh` 现在只是 server.mjs 的薄壳，仓库内 `.run/` 只剩它起的 vite dev server。

UI 单独开发：`npm --prefix common/ui install` → `npm --prefix common/ui run dev`（Vite dev server，8092，把 `/api` 代理到 8091）。

环境变量：`API_PORT`（8091）、`UI_PORT`（8092）、`AGENTS_ROOT`、`RUNTIME_ROOT`，以及 `RUNTIME_*`（见 `engine/runtime/profile.ts`）。健康检查 `curl http://localhost:8091/api/runtime`。

> **本机的环境构成（哪台机器干什么、怎么驱动 Windows 验证机）、首次准备、数据目录、打包/发布、验证流程、提交推送与已知环境坑，都写在 `开发环境与流程.md`（仓库根，**不进 git**，换机器要手动拷）。本文只留架构、不变量与命令速查。**

## 分层边界

| 层 | 路径 | git |
|---|---|---|
| 通用代码 | `common/`（`engine/` `server/` `ui/` `desktop/` `dsh-extension/` `scripts/` `tests/`） | 平台仓库自有 git 管理 |
| 平台层 | `platforms/`（`index.ts` 唯一判断平台；`<os>/os.ts` 只跟 OS 说话；`<os>/shell.ts` 是 Electron 壳的按平台入口） | 平台仓库自有 git 管理 |
| 文档 | `docs/` | 平台仓库自有 git 管理 |
| DSH 扩展 | `common/dsh-extension/`（`plugins/<name>/` 一个插件一个目录 + profile 模板） | 平台仓库 track；安装时落到 `$DSH_HOME/profiles/proto-agent/` |
| 平台的元 Agent | `meta-agent/`（**仓库根目录 = 模板**） | 被平台仓库 track；首次启动被复制成 `<数据目录>/agents/meta-agent/`（活的那份） |
| 用户创建的 Agent | `agents/<name>/` | 各自独立 git 仓库，被 `.gitignore` 排除 |

> **2026-09 目录两分**：`engine/` `server/` `ui/` 已整体移入 `common/`，按平台差异拆出的代码放 `platforms/`。**下文出现的 `engine/xxx.ts`、`server/xxx.ts` 等路径都指 `common/` 下的同名文件**（构建产物在 `dist/common/` 与 `dist/platforms/`，Agent 调用的 CLI 入口是 `dist/common/server/cli/workflow.js`）。

改平台代码时不要碰 `agents/`——那里的东西不属于平台仓库。

## dsh-extension/（在 `common/` 下）

平台在 DSH（DeepSeek Harness）里装的一层扩展，让 dsh 的思考与正文**逐字流式**出来。目录约定：`plugins/<name>/` 一个插件一个目录（每个自带 `package.json`），`profile/` 是要安装到 `$DSH_HOME/profiles/proto-agent/` 的模板，按绝对路径引用这些插件。当前只有 `plugins/assistant-stream/`：它替换（不是旁挂）SDK 的 jsonrpc server 那一行，复用后者的类与 transport，所以 stdout 仍只有一个 writer。

背景：DSH 在 SDK 传输上只发持久事件——每"步"结束后整条 `assistant/message`（一整块 reasoning + 一整块 text）一次到齐，长思考表现为"四十秒没动静、然后一整块砸下来"。它内部一直在发实时帧（agent loop 的 `agent/assistant-stream`，含 `reasoning-delta`），只是那个 server 不转发。补上这条转发即可，帧是实时到的，**零额外延迟**。

- **安装**：`scripts/install.sh` 把 `dsh-extension/profile/` 落到 `$DSH_HOME/profiles/proto-agent/`，只写这一个目录——不碰 `sdk/` `web/` `headless/`、不碰 `settings.yaml`、不碰 DSH 安装本身；平台里没有 dsh 时跳过。**`$DSH_HOME` 默认是平台自己的 `<数据目录>/dsh`，不是用户的 `~/.dsh`**（`server/data-home.ts` 的 `resolveDshHome`；显式设了 `DSH_HOME` 才共用）——否则用户自己 dsh 的 `settings.yaml` 会盖到平台会话上。
- **生效**：`engine/runtime/adapters/dsh-sdk.ts` 在构造时检查 profile 里 `plugin-path` 指向的插件是否存在，存在才传 `--profile proto-agent`。**改完 profile 要重启平台**才生效。
- **降级**：profile 缺失、或仓库被挪走导致那条绝对路径失效 → 自动退回 stock `sdk` profile（整块输出，dsh 照常能用）；重跑 `install.sh` 修好。
- **边界**：只作用于平台启动的 dsh 进程。用户自己的 `dsh web` 等用法、以及 shipped profile 原样不动。

## platforms/ — 唯一跟操作系统说话的地方

核心（`common/`）**不得**出现 `process.platform`，也不得 import `platforms/` 里除 `index.ts` 以外的文件——这条由 `common/tests/platform-boundary.test.ts` 守着，命中即测试失败。

`platforms/index.ts` 按 `process.platform` 选实现；`platforms/<os>/os.ts`（`linux` / `macos` / `windows`）实现同一组接口：`killTree` / `resolveExecutable` / `childSpawnOptions` / `childEnv` / `decodeOutput` / `dataHome` / `fileNamePolicy` / `shellCommand`。接口契约与三平台落点见 `docs/详细设计/16-多平台架构与发布方案.md` §六。`platformFor(id)` 让三平台实现都能在 Linux 上跑单测。

已接线：`killTree`（进程树终止，替掉全部 `child.kill`）、`resolveExecutable` / `childSpawnOptions` / `childEnv`（各 adapter spawn）、`shellCommand`（workflow 的 command gate/action）、`fileNamePolicy.isValidName`（`AgentRepository.assertName`）、`dataHome`（数据目录，见 `开发环境与流程.md` §五）。

## 数据目录（`dataHome()`）

**代码在哪，数据就在哪。** 数据根默认取**源码检出本身**（开发态）；只有打包产物（没带构建配置）才落到平台数据目录——装到 `Program Files` / `/Applications` 时安装目录不可写，所以那里必须另放。`PROTO_AGENT_HOME` 覆盖默认值，`AGENTS_ROOT` / `RUNTIME_ROOT` / `MODEL_CONNECTION_ROOT` 仍可单独覆盖。启动时 `common/server/data-home.ts` 的 `prepareDataDir()` 把 meta-agent 种进 `agents/`（**首次全量复制、之后只补数据目录里没有的文件、绝不覆盖已有**，补进来的会提交），并在数据根**不是**检出时初始化数据根仓库并补 `.gitignore`。

两条必须记住的不变量：

- 数据根仍会被初始化成一个 git 仓库并补上 `.gitignore`（拦住 Chromium 缓存、日志这些不该进版本库的东西）。它**曾经**是元智能体 revision 的来源；元智能体搬进 `agents/` 自带 `.git` 之后，这个仓库不再承载任何东西，平台也不再往它里面提交。**数据根是源码检出时不做这件事**——检出自己的仓库和 `.gitignore` 才是准的，平台不该往里写身份或忽略项。迁移细节与接口见 `docs/详细设计/16-多平台架构与发布方案.md` §3.3 / §12.2。
- 数据根是**唯一**的运行来源：启动**不会**把检出里的 `agents/`、`runtime/` 复制到别处（那会让同一个 Agent 在两处各留一份、各自演化，谁也看不见谁的改动）。检出里跑，数据就在检出里；装到别处，数据在别处。

## 元智能体：模板在仓库根，活的那份在 `agents/`

**`<repoRoot>/meta-agent/` 是模板（平台代码），不是跑起来的那份。** 平台在数据目录首次准备时把它**复制**成 `<dataRoot>/agents/meta-agent/`，那里才是活的元智能体——它和别的 Agent 同在一个 `agents/` 下、自带 `.git`、revision 从自己的仓库解析、fork 时同样要求源仓库干净。`AgentRepository` 因此对元智能体**只有两条**特殊规则：不能创建、不能删除（其余一律走通用路径）。

为什么要这样：以前元智能体是"数据根下的兄弟目录"，于是它没有自己的 git（revision 借父目录）、`list()` 要单独加载它再从 `agents/` 里过滤掉同名、fork 要跳过"源必须干净"——一堆特例。现在一处都不需要。

- **老布局迁移**：数据根下已存在 `meta-agent/`（没有自己的 `.git`）时，同步的是**它**（活的、可能已自进化），不是模板；复制进 `agents/` 后建仓库，旧目录保留不删。
- **模板跟随**：数据目录那份**没被动过**时（工作区干净 + 提交全是平台写的），平台会在模板变化时把它覆盖/补齐过去——这样发布加了新 Skill，没动过的安装会自动拿到。**动过就永久退出**（有自进化提交、手改、或未提交改动都不跟），只记一条日志：合并是那个 Agent 自己的事，平台不替它做。更新**只新增/覆盖，绝不删文件**。

## common/engine/

依赖方向：`server → agent / session / runtime → workflow / knowledge / storage`。

**agent/** — `AgentWorkspace` 判断一个目录是不是合法 workspace（必须有 `agent.md`，`.agent/manifest.yaml` 里有非空 `name`，默认还要求 `.git/HEAD`）。`AgentRepository` 负责 list / load / create / fork / remove，关键不变量：

- meta-agent 既不能创建也不能删除。
- 新建 Agent **永远从 meta-agent fork**，不是空目录；fork 用 `git archive` 从**已提交的 revision** 导出，源仓库必须干净；复制时排除 `.git` 和 `sessions/`。
- `.agent/runtime.yaml` 只有 `provider` / `model` / `permissions` 属于 Agent；凭证和 baseUrl 属于平台。配置坏了只警告并回退平台默认，不会让 Agent 消失。

**session/** — Session 是平台侧会话，钉住 `agent + agentRevision + runtime + model + permissions`，持有完整 `messages[]`。**平台 transcript 是唯一事实来源，`runtimeSessionId` 只是可丢弃的 runtime 句柄**。切 runtime / model / permissions 都会清掉 `runtimeSessionId`，下次 send 时重建——重建会注入一份投影过的 context，因为新 runtime 没有历史。数字资产变更也一样：`agent.md` / `skills/` 是创建时烤进系统提示词的，所以每轮开始时比对 `Session.assetsFingerprint`，变了就 dispose + 重建（`engine/session/assets.ts`）。这是自进化「本会话下一轮生效」的实现；`knowledge/` `workflows/` 是模型当场读的，故意不纳入指纹。状态分两轴：`status`（active/completed/aborted）和 `executionStatus`（idle/running/succeeded/failed/cancelled）；启动时回收 stale 执行、修复指向已消失 runtime 的绑定。

`session/context.ts` 的 `buildContext` 是**纯函数、无 I/O**：`fit`（全部塞得下）或 `trim`（最近 24 条原文 + 更早内容的摘要），只做投影，从不修改存储的 session。

**runtime/** — 统一 `RuntimeAdapter` 接口（`createSession` / `resumeSession` / `send` / `subscribe` / `abort`），**统一 Adapter，不统一 Runtime**。内置 `pi-sdk`（默认，**唯一随包发布**的运行时）、`opencode`、`claude`（spawn 用户自己的 `claude`，stream-json 全事件流）、`dsh`（用 DSH 的 SDK 客户端驱动**用户装的** `dsh`），以及自己 spawn `codex exec --experimental-json` 的 `codex`（item 级流式；能吃说 Responses API 的平台连接，凭证经子进程 env 注入、不落盘，选「默认」则用它自己的登录与配置）——除 `pi-sdk` 外全是"扫这台机器上用户自己装的 CLI"。另有 pi（RPC）和 claude-headless / dsh-headless 这类通用 process 回退（无真实流式）——它们默认不启用，必须经 `RUNTIME_PROVIDERS` 显式加上（`codex` 已默认启用，没装 Codex 时 healthCheck 如实报不可用）。原生事件映射成 `agent_started` / `message_delta` / `reasoning` / `tool_started` / `tool_completed` / `agent_completed` / `agent_error` / `run_cancelled`。每个 adapter 有 busy guard：上一轮没结束再 `send` 会抛 "session is busy"。

新增 provider 见 `docs/runtime-provider-guide.md`；声明式 CLI provider 最短路径是 `<dataRoot>/runtime/providers.json` 或 `RUNTIME_CUSTOM_PROVIDERS`（`engine/runtime/provider-api.ts`，`platform.ts` 装配前调用）；要流式/工具事件的得写真正的 `RuntimeAdapter` 并注册进 `provider-factory.ts` 那张唯一的表。

思考强度走平台统一档位 `low | medium | high | max`（`engine/runtime/thinking.ts`），由各 adapter 映射到自己的原生等级。**注意 dsh 和 pi-sdk 不是同一套词汇**：仓库里有两个 pi-ai fork，pi-sdk 用的 `@mariozechner/pi-agent-core` 顶档叫 `xhigh`，dsh 用的 `@earendil-works/pi-ai` 顶档叫 `max`（实测 dsh 的 deepseek 路由认 `max` 拒 `xhigh`）；opencode 顶档也是 `max`。不设置时不发任何值，保持模型默认。它是 Session 配置而非 Runtime 能力：切换靠清掉 `runtimeSessionId` 重建，adapter 不需要实现 setter。模型缺某个档位时由 adapter 自己按 dsh 的 `clampThinkingLevel` 顺序（先上后下）探测解决，不报给用户。

**workflow/** — 模型是 `Unit = Action + Gate`，Engine 只负责推进。`loadWorkflow` 校验 `name`、至少一个 unit、unit id 唯一、所有跳转目标存在。Action 支持 `command` / 子 `workflow` / 命名 handler；Gate 支持 `command` / `verdict` / `branch` / `type: model|human` / handler。PASS 走 `next`，CONTINUE 循环（受 `max_iterations` 限制），FAIL 按 `on_fail` = `abort|retry|repair|backtrack`。设计说明在 `workflow-engine.md`，Python 版 `workflow_engine.py` 只是参考原型，**不是运行时依赖**。

注意：server 目前只注册了 `skill` handler 和一个把 `skill_status` 映射成 PASS/FAIL 的 `resultGate`（`server/routes/assets.ts`），`python` / `platform` 等动作没接线。

**knowledge/** — 纯文件、无索引：一条知识 = `knowledge/wiki/<uuid>.yaml`，字段 `{id,title,statement,evidence[],createdAt,updatedAt}`。

**model-connections/** — 平台级单个 `model-connections.json`。会**自动合并内置默认 provider**，只有写 `{"id",removed:true}` tombstone 才能隐藏。`list()` 是给浏览器看的（只暴露 `hasApiKey`），`listForRuntime()` 才返回真实 apiKey；所有 runtime context 都会带上这些连接。

注意同名目录：`engine/knowledge/` 是平台代码，`meta-agent/knowledge/` 和 `agents/<name>/knowledge/` 是 Agent 的知识资产。

**schedule/** — 平台内置定时任务调度器。`FileScheduleStore` 持久化到 `runtime/schedules.json`；`Scheduler` 用 `croner` 解析 cron 表达式，到点调用 `SessionService.create()` + `startSend()`，每次触发创建独立 Session。同一任务不并发；失败记录 `lastError` 等下次调度；Server 停则 Scheduler 停，启动时重新注册，不补执行错过的任务。API：`GET/POST/PATCH/DELETE /api/schedules` + `POST /api/schedules/:id/run`（立即执行）。设计文档：`docs/详细设计/14-定时任务调度器设计.md`。

## common/server/

手写路由（`server/router.ts`）：OPTIONS → 204、`:param` 段、按注册顺序匹配、`raw:true` 的路由自己写响应（SSE 就是这种）。`server/app.ts` 组装所有 route 模块，并维护一个 30s 的 runtime summary 缓存，model connection 变化时失效。响应统一 `{data}` 信封，错误抛 `ApiError`。

**没有鉴权**，只绑 `127.0.0.1`——不要当成可对外的服务。但"只绑回环"挡不住**用户浏览器里的任意网页**，所以入口还要校验来源（`server/http.ts` 的 `isTrustedHost` / `isTrustedOrigin`）：`Host` 必须回环（防 DNS rebinding）、`Origin` 必须回环或白名单（防跨站**写**——CORS 只挡读不挡写）、带 body 的请求必须是 `application/json`（`text/plain` 属于简单请求、不触发预检，要求 JSON 就把预检恢复了），另有 8MB 体积上限。权限是应用层预设：`read-only` / `workspace-write` / `danger-full-access`，默认 `danger-full-access`（其中 `workspace-write` 对**没有路径沙箱**的运行时等同于完全权限——见 `RuntimeCapabilities.pathSandbox`）。**UI 权限菜单只列「只读 / 完全访问」两档**，中档 `workspace-write` 从 UI 去掉、服务端 API 仍接受（理由见 `docs/保留问题/05-权限模型的两个缺口.md` §三）。

路由组（前缀 `/api`）：`/agents`（含 `/summary`、`/:name/runtime`、`/:name/fork`、`/:name/{prompt,skills,workflows,knowledge}` 及 skill/workflow run）、`/model-connections`、`/runtime`（`/runtimes`）、`/sessions`（`/messages`、`/events` SSE、`/complete`、`/abort`、`/runtime`、`/model`、`/permissions`）、`/schedules`（定时任务 CRUD + `/:id/run` 立即执行）。

## common/desktop/ — Electron 壳（Windows / macOS）

只做三件：把核心跑起来、给一个窗口、管生命周期（单实例 / 托盘 / 开机自启 / 退出）。**不做业务，也不做平台差异**——两处必须按平台分支的语义（关窗是否退出、托盘图标）在 `platforms/<os>/shell.ts`。

- **不承载后端**：主进程起一个 **sidecar 子进程**（捆绑的 vanilla node，`PROTO_AGENT_HOME` 指向 `app.getPath('userData')`、`API_PORT=0`、从 `runtime/listen.json` 取端口），**不是** `ELECTRON_RUN_AS_NODE`——后者仍是 Electron ABI，原生模块照样撞。
- 渲染层就是浏览器里那个 Web（同源 `http://127.0.0.1:<port>/`），UI 零改动。
- 不在根 tsconfig 的 include 里（要 electron 类型）；单独 `common/desktop/tsconfig.json`，`npm --prefix common/desktop run dist` 打包。**本机（Linux）无法验证 Electron**，只有 Windows CI 能。

## CI 与打包

产物**逐平台不可互换**：原生模块 + 平台二进制必须同平台装、同平台打。两个 GitHub workflow（`ci.yml` 的 ubuntu 矩阵与 `windows-native` job、`release.yml` 的 Windows NSIS 链）、payload 与 Linux 发行包的组装命令、实测体积与装机数据——见 `开发环境与流程.md` §六。

动打包或 `pi-sdk` / `dsh` 这两个适配器前，必须记住的：

- 包里**只内置 `pi-sdk`**（普通 `dependencies`，MIT，随包发，用户不需要再装 CLI）；`claude` / `codex` / `opencode` / `dsh` 一律**扫用户本机装的 CLI**，平台不分发、也不代装。`@anthropic-ai/claude-agent-sdk` **已从依赖里删除**（`claude` 运行时改成驱动用户自己的 `claude` 二进制），所以"按名字删一个 optionalDependency"这条特例没有了：`release.mjs` / `package.mjs` 只跑 `npm prune --omit=dev`，再裁 `@deepseek-ai/*`。**绝不能改成 `--omit=optional`**——`sharp` / `koffi` / `@mariozechner/clipboard` / `@vscode/ripgrep` 的平台二进制本身就是 optionalDependencies，一刀切会让 dsh 的**整棵插件树**加载失败，而对外只报 `no adapter registered for provider "…"`（真因只在 harness stderr 上，见下）。`common/bin/proto-agent` 不再硬编码 provider 名单，直接跟随平台内置的 `BUILTIN_RUNTIMES`（`pi-sdk,opencode,dsh,claude,codex`）；要自定义走 `RUNTIME_PROVIDERS`。
- 适配器一律**懒构造 + 懒加载**（`lazy-adapter.ts` 推迟构造、`dsh-sdk.ts` 的 `loadDshClient()` 推迟解析）：**缺 CLI / 缺包时 `healthCheck` 必须返回 false、UI 显示"不可用"，绝不能让服务因为少一个包或一个 CLI 起不来**——硬约束，别退回静态 `import`。
- 运行时二进制解析顺序（设置 → `RUNTIME_*_COMMAND` → PATH，含 Windows `.cmd` 垫片）见 `engine/runtime/commands.ts` 与 `platforms/<os>/os.ts`；打包与实测体积见 `docs/详细设计/17-Linux打包与发布.md`。

## 测试

vitest，**没有配置文件**（走默认 glob `**/*.test.ts`）。用例平铺在 `common/tests/`，按被测模块命名，没有 unit / integration 目录划分。不联网、不需要 API key；runtime adapter 是对着临时目录里的**假可执行文件**测的（`FAKE_PI_SOURCE` / `FAKE_DSH_SOURCE`，靠 `FAKE_PI_MODE` / `FAKE_DSH_MODE` 切行为），没有共享 fixture 目录。

较慢 / 易 flaky：`agent.test.ts`、`storage.test.ts`（真跑 git）、`runtime.test.ts`（真起 Node 进程 + 轮询）、`runtime-pi.test.ts`、`runtime-pi-sdk.test.ts`（真等 pi 的重试退避，~4s）、`runtime-dsh-sdk.test.ts`（真起解释器进程，时序敏感）。约定与验证流程见 `开发环境与流程.md` §七 / §八。

## Agent 资产与自进化

`meta-agent/` 是元 Agent，负责创建 / 修复 / 进化其它 Agent。它的 `skills/_spec/` 是写 Skill 的规范：`SKILL_SPEC.md`（十维质量标准，≥8/10）、`SKILL_TEMPLATE.md`、`QUALITY_CHECKLIST.md`、`VERSIONING.md`（semver，任何修改至少 PATCH）。**改 `meta-agent/skills/**` 前先读这几个。**

自进化是 **V1-A skill-first**（`docs/详细设计/13-自进化机制设计.md`）：`触发意识 → Analyze → Plan → Human Approve → Apply → Verify → Git Commit`。没有 Candidate / Benchmark / Baseline / Promotion——那些是 legacy。核心不变量（`meta-agent/agent.md` + `meta-agent/skills/self-improve/SKILL.md`）：

- 没有人类明确批准，不动长期资产；**Plan 一变，原批准立即失效**。
- 只能改 `agent.md` / `skills/` / `knowledge/` / `workflows/`。
- Apply 前 Plan 路径必须干净；只按 Plan 里的路径逐个 `git add`，禁止 `git add -A` / `git add .` / 目录级白名单；回滚只回滚本次 diff，禁止 `git reset --hard`。
- 进化 commit 后**本会话下一轮生效**（平台按指纹重建 runtime session），不是"下一个新会话"；行为复测因此只能放到下一轮做。
- **可量化的改动必须用 Benchmark / Baseline 证明**：先冻结 Benchmark、记 baseline，改动后同尺复测，达标才提交；不可量化则跳过并在 Plan 写明理由（判不准算不可量化）。Benchmark 存在 `meta-agent/evaluation/`，以确定性检查为主（workspace / workflow / skill frontmatter / 能力地图一致性）。
- 不得删除或削弱自身的自进化入口（`agent.md` 的 Self-Evolution 段 + `skills/self-improve/`）。

继承只在**创建时**发生（fork 快照复制），之后下游 Agent 终生独立。平台没有运行时同步公共资产的机制，也不应该有。**但平台会拒绝 fork 一个已经没有 `skills/self-improve/SKILL.md` 的源**，避免把"不会自进化"的母体传下去；fork 时还会重写 agent.md 第一段里的自称（H1 与身份块），后面章节对母体的提及保留不动。

## 已知坑

- `README.md:79-82` 还留着未解决的 merge conflict 标记；`README.md`（和本文件的历史版本）写 meta-agent 的位置是 `agents/meta-agent/`——数据目录里**活的那份**确实在那儿，但仓库里的模板是 `meta-agent/`。
- **UI 现在由 API 同端口提供**：`common/server/static.ts` 把 `GET /`、`/assets/*` 从 `common/ui/dist` 发出去，`/api/*` 永不回落 SPA。生产形态是 `npm run serve`（构建前后端 + 单端口起服务）；Vite dev server（8092）只留给纯前端迭代。
- **启停脚本已 Node 化**：`common/scripts/server.mjs`（`start|stop|restart|status`，跨平台）是真正的启停；`common/scripts/install.sh`、`common/scripts/start.sh`、`common/scripts/server.sh` 保留为 POSIX 开发便利。仓库根的 **`./start.sh` 是跨落点的快速启动器**——源码检出处先装依赖再起 `common/bin/proto-agent`，发行包直接起 `bin/proto-agent`（判据同 `payload-guard.mjs` 的 `CHECKOUT_MARKERS`），由 `release.mjs` / `package.mjs` 打进产物。DSH 扩展 provisioning 在 `common/scripts/provision-dsh.mjs`（Windows 也跑得起来，失败会显式警告）。
- **`git archive` 的解包不再靠外部 `tar`**：`common/engine/storage/tar.ts` 自己解 ustar / PAX / GNU 长名，消掉 Windows 上那个未声明的依赖。
- `.gitignore` 覆盖 `dist/`、`node_modules/`、`/runtime/`、`/agents/`、`sessions/`、`.run/`。

## 文档

- `开发环境与流程.md`（仓库根，**不进 git**，换机器要手动拷）— 本机开发环境与流程：机器角色、怎么驱动 Windows 验证机、命令/端口/环境变量、数据目录、打包发布、验证与提交推送、已知环境坑。
- `docs/整体设计.md`、`docs/技术架构设计.md` — 架构基线，先读这两个。
- `docs/详细设计/` — 分模块详细设计，入口是 `00-详细设计总览.md`。
- `docs/详细设计/16-多平台架构与发布方案.md` — 目录两分（`common/` + `platforms/`）、平台层 9 个接口、打包与 CI、逐项平台兼容性。
- `docs/保留问题/` — 已识别但未实现的设计问题（P0/P1/P2）。
- `meta-agent/skills/_spec/` — Skill 编写规范。
