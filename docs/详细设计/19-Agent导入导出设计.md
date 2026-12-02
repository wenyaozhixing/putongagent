# 19. Agent 导入 / 导出设计

> 配套实现：`common/engine/agent/transfer.ts`、`common/engine/storage/git.ts`、`common/engine/storage/zip.ts`、`common/server/routes/agents.ts`、`common/server/cli/agents.ts`。
> 本文定义**一个 Agent 怎么装进一个文件、又怎么在另一台机器上原样装回来**。

## 一、要解决的问题

把一个 Agent 从一台机器搬到另一台，此前只能手工 `zip`。手工方式踩过两个坑，本设计正是为消除它们：

1. **工作区脏 → 搬过去的 Agent 可能带着脏状态。** 手工 zip 会丢可执行位，导入后 `git status` 立刻显脏；
   `fork` 以前硬拒脏工作区（`repository.ts`），现在不拒了（按当前工作区做快照），但脏状态仍会让用户困惑。
2. **`.agent/runtime.yaml` 的 `model` 是别机的连接 UUID**，目标机不存在，导入后要手工重选模型。

## 二、格式：`.zip` = 一个资产快照 bundle + 运行时状态

导出物是**单个 `.zip`**，里面两样东西：

- `repo.bundle` —— **资产快照**：工作区当前的全部资产，压成**一个提交**（`GitRepository.bundleSnapshot`，
  即 `git init` 临时仓库 → 拷资产 → 单次 commit → `git bundle create <file> refs/heads/<branch>`）。
  它承载**资产内容 + 分支尖端 + 文件模式**，但**不含历史**。
- `sessions/`、`memory/` —— `.gitignore` 排除的运行时状态（对话记录、记忆）。git 带不走它们，单独打进去；导入后它们仍是被忽略的文件，工作区照样干净。

**导出边界是「资产」，不是「仓库历史 + 运行时状态」。** 早期实现是 `git bundle create <file> HEAD`（全历史），
于是 Agent 渲染出的成片一旦被 commit 就**永久**留在包里、体积只增不减：实测 `代码动画` 的导出包 26.9MB 里
25.9MB 是 `artifacts/demos/` 下 11 个 mp4/gif，真正的资产（agent.md / skills / knowledge / workflows）只有 0.49MB。
改成单提交快照后同一个包 0.19MB，且**不需要重写任何存量 Agent 的 git 历史** —— 历史里的产物 blob 天然进不了包。

**不进包的东西**（`transfer.ts` 的 `EXCLUDED_FROM_PACK` 与 `NEVER_ASSET_SEGMENTS`）：

- `sessions/`、`memory/` —— 运行时状态，由 `includeState` 单独决定（见下）；
- `artifacts/` —— 产物目录（`workspace.ts` 的 `UNVERSIONED_OUTPUT`）。它是资产的**输出**，不是资产：
  既不进 git（新建 / fork 的工作区 `.gitignore` 里就有它，存量 Agent 由启动扫描补上），也不进包；
- `tasks/` —— 过程记录（`workspace.ts` 的 `UNVERSIONED_WORK`，2026-11-12 新增）。任务是过程，不是资产：
  台账、草稿、截图、渲染中间件随时可删，重做一次就再生成。它 2026-11-12 从资产白名单里移出，同时进
  `.gitignore`、进 `EXCLUDED_FROM_PACK`（**已提交过也不带**），并从 fork 的「记忆」组里去掉。
  起因是一次实测：`宣传运营` 的一支宣传片把 `tasks/<任务>/` 灌到 114MB（Chrome 渲染临时目录 48MB +
  348 张中间帧 59MB + 成片 5.6MB），全部被算成「资产」，用户在导出弹窗看到的是「资产 116MB」；
- `.agent/local.json` —— 本机设置（`MACHINE_LOCAL`）；
- `node_modules/`、`.venv/`、`__pycache__/` —— 环境产物（`NEVER_ASSET_DIRS`），**任意层级**都排除；
- `tmp/` —— 中间件（`UNVERSIONED_WORK` 的第二个条目）：渲染帧、Chrome profile、解压下载、临时虚拟环境；
- 同一类东西的其它叫法（`workspace.ts` 的 `NEVER_ASSET_PATTERNS`，按目录名模式匹配）：
  `<工具名>-venv`、裸 `venv/`、`env/`，以及 `.chrome-render` / `.chrome-profile` / `puppeteer-cache` /
  `playwright-user-data` 这些浏览器临时目录。起因是一次实测泄漏：`语音工作室/tools/chatterbox-venv`
  是 387MB 的完整 Python venv，只因为它不叫 `.venv/` 就被算成资产并进了导出包。

**白名单 vs 排除法**：规格里最初建议白名单（`agent.md` / `skills/` / `knowledge/` / `workflows/` /
`.gitignore` / `.agent/*`），当时实测的资产远不止这些（`evaluation/`、`evolution/`、`experience/`、
`scripts/`、`tasks/`、`upgrade.md`），于是实现取了「除了明确不是资产的，都带上」。**这个选择被现实验证过一次是错的**：
排除法下「未跟踪」= 「算资产」，实测 `代码动画` 的 `work/` 下 295 个动画过程文件（样张 PNG、mock 帧 HTML、
4.4MB 地图数据包）全部未跟踪，把导出包从 ~1MB 撑到 33MB。现在改为**按跟踪状态分开判**：

| 状态 | 规则 | 依据 |
|---|---|---|
| 已跟踪（`git add` 过） | 全算资产（减去上面的硬排除；`tasks/` 例外，提交过也不带） | git 索引本身就是作者亲手维护的白名单：进了提交就说明有人认领 |
| 未跟踪、落在 `skills/ knowledge/ workflows/ scripts/ evaluation/ evolution/ experience/ .agent/` 这 8 个目录内 | 算资产 | 可能是还没 commit 的真资产（实测：`新技术调研Agent` 的 `knowledge/tech-radar/` 简报）；这 8 个目录在量产 10 个 Agent 里全部存在 |
| 未跟踪、本身在**顶层**且是 `*.md` / `.gitignore` / `.gitattributes` | 算资产 | 实测 10 个 Agent 的顶层文件只有 `agent.md`、`gene.md`、`.gitignore`（各 10/10）与 `upgrade.md`（8/10），没有非 Markdown 资产 |
| 未跟踪、在其他位置（`work/`、`.runtime-test/`、顶层 `*.zip` …） | 不进包，**但写进 `warnings` 点名** | 未跟踪 = 没人认领；静默丢不可接受，点名可以 |


为什么不是「zip 整个工作区（含 `.git`）」：

- zip 不保证保留**可执行位**。`skills/dispatch-agent/scripts/dispatch.sh` 这类 `100755` 的文件拷出来会变 `644`，导入后 `git status` 立刻显脏（以前连 `fork` 都被挡）。bundle 由 git 负责文件模式与历史，绕开这个坑。
- 直接拷 `.git` 还可能把来源机在途的 `index` / `refs` 一起带上。

bundle 只含**已提交对象**，所以干净工作区导出的包天生干净；即使脏也只是「导入后显脏」这一种可解释状态（不再挡 `fork`）；体积也更小。

**工作区脏也照导**：未提交 / 未跟踪的文件不会让导出失败 —— 快照本来就是「当前工作区的样子」，它们本来就在里面。
全程**不动**本地索引、引用与历史（导出仍是只读操作），包里的内容也仍然是一个干净提交。
同一口径也用在了 `fork` / 创建智能体上（`GitRepository.exportWorktreeToDirectory`）：源工作区脏时副本取
当前工作区内容，不再以 `workspace has uncommitted changes` 拒绝。

**不含**平台级密码（密码在 `<agentsRoot>/.platform/passwords.json`，不在工作区里）。

**会话与记忆可关**：导出的 `includeState: false`（HTTP `?includeState=0`、CLI `--no-state`）只打包 `repo.bundle`；对应导入的 `restoreState: false`（`?restoreState=0`、`--no-state`）只恢复资产。迁移整机用默认（全带），把 Agent 当模板/种子分发时用「仅资产」，对方从空对话开始。

**打包什么由用户勾**（UI 导出弹窗三个 checkbox，服务端对应三个独立开关）：

| 勾选 | 内容 | 默认 | 关掉的开关 |
|---|---|---|---|
| 资产 | `repo.bundle`（单提交快照） | 必选（UI 不可取消） | `?assets=0` / `--no-assets`（只备份数据，这份包导入不回来） |
| 会话 | **只有对话文本**：`sessions/<id>.json`、`sessions/<id>.<exec>.ndjson`（+ `memory/`） | 开 | `?sessions=0` / `--no-sessions`（记忆跟随会话） |
| 附件 | `sessions/attachments/` | 开（CLI/API）/ UI 默认不勾 | `?attachments=0` / `--no-attachments` |

为什么把附件单独拆出来：它是**唯一会失控**的一类。实测 `自开发agent` 的 `sessions/` 181MB 里 177MB 是附件、
正文只有 2.9MB。两样绑在同一个 `sessions/` 里就只能「全带」或「全不带」——用户想带着对话接着聊（几百 KB），
却被迫搬上几百 MB 的 PDF/视频。

**`sessions/` 下的目录不是会话**（2026-10-24 定）：

- `attachments/` 是附件原件，由上面的「附件」勾选单独控制。
- `env/`、`workflow-runs/` 等是可重建的运行时数据（依赖、venv、node_modules、运行记录），**不进包、也不计入估算**。
  来历：`代码动画` 当时为了不把 `node_modules` 提交进资产，把依赖装进了唯一被 `.gitignore` 覆盖的 `sessions/`，
  攒到 906MB（node_modules 468MB + venv 413MB + puppeteer 87MB），而真实对话只有 0.19MB —— 老逻辑把它
  当成「会话正文」导出，用户勾「会话」就得搬走近 1GB。现在「会话」只取 `sessions/` 顶层的对话文本文件。
- `sessions/` 整目录本来就不进 git（`IGNORED_STATE` → `.gitignore` 的 `sessions/`），实测三个 Agent 的
  `git ls-files | grep '^sessions/'` 均为 0 条 —— 这条不需要改，只需守住。

**勾之前先看见体积**：`GET /api/agents/:name/export-estimate` → `{ assets, sessions, attachments, memory }`（字节）。
服务端遍历文件系统算**原始体积**（不打包，所以快；zip 里还会 deflate 压一点，真实包只会更小）。
UI 弹窗打开即取，每行右侧显示对应体积，底部实时给「预计约 X」；勾上附件且超过 20MB 时另有一条提示。
估算失败不影响导出（只是不显示数字）。

**要历史请显式要**：`withHistory: true`（HTTP `?withHistory=1`、CLI `--with-history`）回到旧行为（全历史 bundle，
含历史里的产物），只给整机迁移 / 要保留演进轨迹的场景用。

**体积护栏**：包超过 20MB（`EXPORT_SIZE_WARN_BYTES`）时导出仍成功，但 `warnings` 里点名包内最大的 5 个路径与体积，
让用户当场看见是哪个文件把包撑大的，而不是拿到一个 27MB 的 zip 再来问。

**向后兼容**：导入侧按魔数识别格式，旧的裸 `git bundle`（`.agentpack`）仍能导入。

## 三、导出

`exportAgent(root, file, { includeState, withHistory })`：

1. 列路径：`git ls-files --cached --others --exclude-standard`（索引里的 + 未跟踪未被忽略的），再过 `selectAssets`
   的两道判：硬排除（`sessions/`、`memory/`、`artifacts/`、`.agent/local.json`、任意层级的 `node_modules/` 等），
   以及「未跟踪文件必须在 `UNTRACKED_ASSET_DIRS`（9 个资产目录）内，或顶层 `*.md` / `.gitignore` / `.gitattributes`」。
   被 `--exclude-standard` 挡掉的本来就不在列表里；
   被第二道挡掉的未跟踪文件会进 `warnings`（`estimateExport` 与 `exportAgent` 共用这套规则）。
2. 资产（除非 `includeAssets: false`）默认走（`withHistory: false`）→ `GitRepository.bundleSnapshot`：在临时目录 `git init`，把上面那些路径按原样拷过去
   （**带着文件模式**，可执行位不能丢），`git add --all --force`（必须 `--force`：拷贝过去的 `.gitignore` 会把它自己
   忽略的文件挡掉，那些资产就静默丢了），单次 commit（`agent: 导出快照（仅资产）`），再 bundle 分支引用。
   全程不动原仓库的 index / refs / worktree。
3. `withHistory: true` → 回到 `bundle()` / `bundleWithWorktree()`（全历史；脏工作区在临时克隆里补一个快照提交）。
4. 运行时数据按勾选逐个加进去（fflate 流式打 zip）：会话正文按 `sessions/` 的**每一条目**加入（附件目录除外），
   附件单独作为一个条目 `sessions/attachments`，`memory/` 一个条目。所以「只带会话不带附件」是能成立的 —— 整体
   打 `sessions/` 就做不到。三者全关且没有资产时直接拒绝（不产出空包）。
5. 包体积 > `EXPORT_SIZE_WARN_BYTES`（20MB）→ 加一条点名大文件的 warning。

## 四、导入

`importAgentPack(agentsRoot, packFile, { name?, onConflict?, knownConnectionIds?, restoreState? })`：

1. 识别 zip（魔数 `PK`）还是裸 bundle。zip 先解到临时目录，取其中的 `repo.bundle`。
2. `git clone <bundle>` 到一个**临时目录**（`<agentsRoot>/.importing-<uuid>`）；删掉 `origin`，写仓库级 git 身份（Agent 会自己跑裸 `git commit`）。
3. `restoreState !== false` 时，把 zip 里的 `sessions/`、`memory/` 铺回克隆出的工作区（它们被 gitignore，不影响工作区干净）；`false` 时跳过。
4. 校验：`agent.md`、`.agent/manifest.yaml`、`git`；并**必须解析得到 `self-improve`**（同 fork 的判据——不能自进化的 Agent 不许入列）。判据是「解析后能不能拿到」：包里有 `skills/self-improve/SKILL.md` 就用包里的，没有就用本机共享池那份（自进化是池的能力，不是每个 Agent 的资产；两边都没有才拒绝）。包里的 `asset_ref` 保留不进改写。
5. 定名：`options.name` 或 manifest 名；走 `platform.fileNamePolicy`；不许 `meta-agent`。
6. 改名（若需要）：改写 `.agent/manifest.yaml` 与 `agent.md` 的 H1。
7. **模型悬空修复**：`model` 是 `connection:<id>:…` 且 `<id>` 不在本机连接里 → 丢掉 `model`、保留 `provider`。
8. 以上任何改写都**补一次 commit**（`agent: import <name>`），否则工作区一出生就是脏的（又踩坑 1）。
9. **全部校验与提交完成后**，才动正式目录：`replace` 先把旧 Agent 挪到 `.replaced-<name>-<ts>`（可回退），再 `rename` 临时目录就位。

同名默认 `abort`（抛 `ConflictError` → HTTP 409）；可选 `replace` / `rename`（自动 `-2`、`-3`）。

## 五、入口

| 入口 | 用法 |
|---|---|
| CLI（迁移主力，不碰端口） | `agents.js export <name> [--out f] [--no-assets] [--no-sessions] [--no-attachments] [--no-memory] [--no-state] [--with-history]`；`agents.js import <f> [--name n] [--on-conflict abort\|replace\|rename] [--no-state]`（`f` 为 `.zip`，旧的 `.agentpack` 也认） |
| HTTP | `GET /api/agents/:name/export-estimate`（各勾选项体积）；`GET /api/agents/:name/export?assets=&sessions=&attachments=&memory=&withHistory=`（流式下载 `.zip`；旧口径 `?includeState=0` 仍认）；`POST /api/agents/import?name=&onConflict=&restoreState=0`（raw body） |
| UI | 每张卡片左下角「导出」：弹窗里逐个勾「资产（必选）/ 会话 / 附件」，每行右侧显示体积、底部给合计，勾附件超 20MB 会提示；首页顶栏「导入智能体」仍是二选一「含会话与记忆 / 仅资产」；导入同名时弹确认框问是否覆盖 |

导入后**无需重启**：`AgentRepository.list()` 每次直读磁盘，UI 刷新即可见。

## 六、验收不变量

导入完成后应同时成立：

- [ ] 工作区 `git status` 干净；`git log --oneline` **只有 1 个提交**（导出的资产快照；要历史得显式 `--with-history`）
- [ ] 包内没有 `artifacts/`：产物既不进 git、也不进包
- [ ] `agent.md` + `.agent/manifest.yaml`（`name` == 目录名）齐全；`self-improve` 解析得到（包里带一份，或本机共享池提供）
- [ ] 勾了会话/附件/记忆的，按来源原样带回（没勾的那个目录整个不出现，不是空壳），且仍是 gitignore、不含在 `git status` 里
- [ ] 无指向临时 bundle 的 remote
- [ ] `.agent/runtime.yaml` 不含本机不存在的 `connection:` UUID
- [ ] `AgentRepository.fork(name, …)` 能成功 fork（坑 1 已消除）
