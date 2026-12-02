# 28 Agent 市场接入 · 论证与取舍（过程记录）

> 规范以《28-Agent市场接入设计.md》为准（每个功能 ≤3 句）。本文件保留当时的取舍、实测数据与被否掉方案，供追溯，不作为验收依据。

# Agent 市场接入设计

> **状态：** 评审稿 v2（v1 经 产品发布和运营 / 产品开发 / UI设计师 / 评审Agent 四方评审后重写）　**日期：** 2026-11-05
> **范围：** 平台客户端（`common/ui` + `common/server`）接入已上线的市场后端 `https://putongagent.com`，让用户能浏览、看详情、把市场里的 Agent 装到本机。
> **不在范围：** 市场后端 `hub/`（产品发布和运营负责）、付费购买、上传上架、评分评论、自动后台更新。

## 0. 评审结论摘要（v1 → v2 改了什么）

骨架三条判断被四方认可：**不新造包格式（复用 `importAgentPack`）、服务端代理出站、不引入数据库**。
v1 的十七处错误已全部改成硬约束，其中六条属于「不改就是线上事故」：

| # | v1 的说法 | 事实（代码取证） | v2 定案 |
|---|---|---|---|
| 1 | 更新=覆盖，本地会话/记忆「按导入语义保留」 | `transfer.ts:557-581`：replace 把旧目录整份 `rename` 到 `.replaced-<name>-<ts>`，新目录只有包内容；`repository.ts:83` 跳过 `.` 开头目录 → 旧会话在本机**看不见也删不掉** | 市场安装**绝不默认覆盖**：省略参数走 `abort` 探测，撞名时让用户在「改名安装（推荐）/ 替换 / 取消」里选；「替换」必须显式点，确认框写「本地会话与记忆会被移到备份目录，界面上不再可见」 |
| 2 | 调用 `importAgentPack` 即可 | 缺 `knownConnectionIds` 会把包里引用的模型**静默清空**并给一条假 warning（`transfer.ts:678-685`） | 必传本机连接 id 集合（照 `routes/agents.ts:195`） |
| 3 | 用详情接口的 `sha256` 校验 | `_detail` 与 `_grant` 各查一次「最新 live 版本」，中间发新版 → 正常包被判坏；v1 还给 detail 加了 30s TTL 把这个窗口放大 | 校验基准**只用 `POST …/download` 返回的 `sha256/size`**（与 `version_id` 同源）；删掉 detail TTL |
| 4 | 直接 `POST /api/market/.../install` | 前端 `REQUEST_TIMEOUT_MS=8000` 且失败自动重试一次（`api.ts:75,126-142`）→ 512MB 包必然前端报错而服务端还在装 | install 用长超时（不设 8s 闸）+ 服务端注入 `installing` 状态，前端刷新可恢复 |
| 5 | 安装不影响受密码保护的 Agent | `agent-lock.ts` 的 `targetedAgents()` 只认 5 个 head，`market` 走 `return []` → 加锁的 Agent 能被覆盖 | `targetedAgents` 加 `market` 分支（按 slug→`installedName` 与 body 的 `name` 判定） |
| 6 | `hasScripts` 是「后端真值」，可信 | `_manifest_flag(...) is True` 把「manifest 坏了」折叠成 false；`inspect_pack` 在 bundle 解析失败时回落扫外层 zip，`skills/` 在 bundle 里看不到 → 含脚本包可带 `hasScripts:false` 上架 | 上游值只作**提示**（三态，`null` 按「未确定」展示）；**真实脚本清单在包落地后由本机自扫**，用它做确认框内容 |

其余采纳：入口从「页签行」改为**顶栏「导入智能体」左侧**（页签行是 `border-radius:999px; overflow-x:auto` 的单个胶囊，市场会滚出视口且与「可右键改名/删除的分组」语义冲突）；`installs.json` 与真实目录**交叉对账**；排序复用现有下拉而不是再造两段按钮；法务文本改动是**全员重新同意事件**（需人批准，见 §8）。

## 1. 定位

平台已有「我的智能体」目录（`common/ui/src/agents/AgentCatalog.tsx`，`#/`），进入方式只有两条：AI 新建、导入本地 zip。市场是第三条：**从线上目录里挑一个装到本机**。

边界一句话：**市场只负责把别人的 Agent 包装进本机**；装完它就是普通本机 Agent——对话、导出、删除、升级全走现有链路。市场**不保留控制权**：不能远程删、不能远程改、不轮询。

```text
市场后端（已有，线上）  https://putongagent.com/api/v1/market/*
        ↓ 服务端出站（唯一出口，走用户配置的代理）
平台服务端（新增）      common/engine/market/{client,store}.ts  +  common/server/routes/market.ts  →  /api/market/*
        ↓ 同源 HTTP（浏览器永不直连外网）
平台界面（新增）        common/ui/src/views/market.tsx + agents/MarketCard.tsx + views/market-detail.tsx
        ↓ 安装落地
既有 POST /api/agents/import 的引擎语义（importAgentPack），不新写解包
```

### 1.1 资源与市场 Agent 的关系（2026-11-06 定）

一句话：**市场包里只有这个 Agent 自己的领域资产；平台能力归共享池，装到哪台机器都由那台机器的池提供。**

| 属于谁 | 内容 | 会不会进市场包 | 装完后从哪来 |
|---|---|---|---|
| 这个 Agent 自己 | `agent.md`（身份）、领域 `skills/`、领域 `knowledge/`、领域 `workflows/`、`.agent/manifest.yaml` | 进 | 包里的真副本（它的商品内容） |
| 平台共享池 | `self-improve`、`gene.md`、平台/通用技能与知识、平台脚本 | **不进** | 装载机的 `<数据根>/shared-pool/`（隐式引用，随平台更新） |
| 本机运行时 | `sessions/`、`memory/`、`.agent/local.json` | 不进（隐私 + 机器本地） | 装载机自己的，空着开始 |

三条推论：

1. **自进化不是商品**：`skills/self-improve` 只在池里，任何 Agent（含市场装进来的）都不该留一份副本——否则池修一次要修 N 份，正是引用机制要消灭的东西。
2. **安装不再依赖「包里带自进化」**：导入门禁用 `resolveSkillDir` 判「解析后能不能拿到」。包里没有、池里有 → 收（并在 warnings 里说明「自进化等平台能力由本机共享池提供」）；两边都没有（本机池缺失）→ 拒，并点名池路径。
3. **包里那条 `asset_ref` 保留**：它记录的是「我引用哪个池、打包时池是什么版本」，删了只会丢信息，落地行为一模一样（引用本来就是隐式的）。整机迁移/离线机走 `exportAgent(includeSystemAssets)`，那种包是自包含的，装到没有池的机器也能跑。

## 2. 现状（取证）

| 事项 | 事实 | 出处 |
|---|---|---|
| 市场线上站 | `https://putongagent.com/market/`（`protohub.service`，FastAPI + SQLite） | 产品方 `memory/entries/hub-market.md` |
| 包格式 | `agents.js export <name> --no-state` 的 zip：`repo.bundle`（单提交快照）+ assets；**不含** sessions/attachments/memory | `docs/详细设计/19-Agent导入导出设计.md` |
| 包准入（导入侧） | `self-improve` **解析得到**才收：包里有用它，没有就用本机共享池（`transfer.ts` 的 `resolveSkillDir` 门禁）；都没有才拒 | 代码 |
| 导入接口 | `POST /api/agents/import?onConflict=abort\|replace\|rename&restoreState=0`，raw zip，≤512MB | `common/server/routes/agents.ts` |
| 目录模块 | 分组页签 + 网格 + 卡片菜单；搜索/排序纯前端；数据全量来自 `/api/agents` | `21-Agent目录模块设计.md` |
| 平台数据层 | `runtime/*.json`（无 SQLite、无原生模块） | 现状 |
| 出站网络 | `applyOutboundNetwork()` 统一代理/NO_PROXY；超时 `resolveOutboundTimeouts()` | `common/engine/runtime/network.ts` |
| 原子写 | `writeFileAtomic()`（含 Windows EPERM/EACCES/EBUSY 退避） | `common/engine/agent/atomic-write.ts` |
| 流式落盘 | `Readable.fromWeb` + `createWriteStream` + `pipeline` | `common/engine/storage/zip.ts:239-242` |
| 付费 | `price_cents>0 && user_id 为空` → 402；无支付实现 | `hub/hub/app.py:_grant` |
| 测试框架 | **vitest**（`package.json:8`），`common/tests/` 130 文件全用 `vitest`，无 `node:test` | 代码 |

**结论：不需要新包格式、不需要新解包代码、不需要数据库、不需要新测试框架。**

## 3. 上游契约（照抄）

基址 `MARKET_BASE_URL`（服务端环境变量，默认 `https://putongagent.com`；自建 hub / 私有部署改它即可）。所有相对路径（`url`、`/pkg/<token>`）**一律与 baseUrl 拼接**。

### 3.1 列表 `GET /api/v1/market/agents`

`q`（≤80 字，服务端 FTS5，中文两字可搜）、`sort=new|hot`、`cursor`（keyset：`created_at|id` 或 `hot_score|id`）、`limit`。

**数字以代码为准**：`hub/hub/config.py:20-22` → `page_size=20`、`page_size_max=60`；`app.py:127` 会把 limit 夹到 60（Query 的 `le=100` 是无效上限）。客户端固定请求 20，末页以 `nextCursor===null` 判定。

```json
{ "items": [{ "slug":"wechat-ops","title":"…","summary":"…","tags":["运营"],
  "priceCents":0,"currency":"CNY","free":true,"version":"1.0.0","size":395478,
  "sha256":"532cb59f…","downloads":12,"hotScore":3.0,"createdAt":"…Z","updatedAt":"…Z",
  "url":"/market/wechat-ops/" }], "nextCursor": null }
```

### 3.2 详情 `GET /api/v1/market/agents/{slug}`

列表字段 + `descriptionMd`、`manifest`（JSON 字符串）、`changelog`、`versions[]`、`agentId`、`hasScripts`。

**`manifest` 是「包体检摘要」，不是 `.agent/manifest.yaml`**（2026-11-04 打真市场实测）：内容是
`{entries, uncompressed, assetFiles, hasScripts, scriptFiles[], top[], flags[]}`，**不含身份名/显示名**。
两个后果：

- 平台**拿不到身份名**，同名冲突不可能在下载前判出来 → 只能在包落地后由 `importAgentPack` 判定（见 §4.3）。
- `scriptFiles[]` 是上游扫包得到的真实脚本清单，比 `hasScripts` 这个布尔可信——详情接口把它原样带给界面，
  让「这个包会在你机器上跑什么」具体到文件名，而不是只有一句笼统的警告。

### 3.3 下载

1. `POST /api/v1/market/agents/{slug}/download` → `{url:"/pkg/<token>", expiresAt, sha256, size, filename}`
2. `GET {baseUrl}/pkg/<token>` → `application/zip`。**必须用 `/pkg/`**（nginx 对它 `access_log off`；`/api/v1/downloads/{token}` 会把令牌写进访问日志）。
3. 令牌 **5 分钟一次性**：`_take` 在**返回文件前**就标 `used_at` → 中途断流必须**重新换令牌再下一遍**；重放同一 token 只会 410。

### 3.4 错误信封（v1 写错，这里按实现）

- 业务错误：`{"error":{"code","message"}}` —— `bad_sort`(400)、`payment_required`(402)、`not_found`(404)、`token_invalid`(410)、`http_error`(5xx)。
- 参数越界（`limit=999`/`q>80`/`cursor>64`）走 FastAPI 校验：**422 `{"detail":[…]}`**，没有 `error.code`。
- 市场 API **从不返回 503**（`/healthz` 只监听 `127.0.0.1:8100`，客户端物理上收不到；v1 那条映射删掉）。
- 客户端规则：有 `error.code` 用之，否则按 HTTP 状态兜底。

## 4. 方案

### 4.1 入口与路由

| 项 | 决定 | 理由 |
|---|---|---|
| 入口 | **顶栏 `.topbar-actions` 里、「导入智能体」左侧**：`.secondary`、38px、`Store` 15px 图标 + 「市场」 | 顶栏语义是「对智能体做什么」；市场与「导入智能体」是同一动作的两种来源。放页签行会与分组筛选语义打架（页签可右键改名/删除、带计数、`aria-pressed`，且胶囊横向滚动会把入口滚出视口） |
| 发现性补偿（必须做） | ① 目录空态加「还没有智能体？去市场看看」②「全部」+ 无搜索时，网格末格虚线卡并列「去市场逛逛」与「＋ 创建智能体」 | 顶栏是动作区，光靠它可发现性不够 |
| 路由 | `HomeView` 加 `"market"`；`Route` 加 `{kind:"home", view:"market", slug: string\|null}`；`#/market`、`#/market/<slug>` | 现有 `parseRoute` 对非 `a` head 一律回首页，不加分支深链会静默失效 |
| 详情 | **整页** `#/market/<slug>`，不是弹窗 | 要放正文、changelog、脚本清单、许可与风险、冲突选择 |
| 动作位置 | 详情页标题行**右上**，不做底部固定条 | 固定条会遮正文末段并与 `.home-footer` 打架 |
| 返回 | `← 市场` 回 `#/market`；安装成功给「打开该 Agent」→ `#/a/<name>/chat` | |

### 4.2 服务端三层

```text
common/engine/market/client.ts   上游 fetch 封装：UA(`Proto-Agent/<version> (<platform>)`)、超时、错误码映射、baseUrl 拼接
common/engine/market/store.ts    cache.json / installs.json（writeFileAtomic）、installs↔/api/agents 对账、tmp 清理
common/server/routes/market.ts   编排：代理只读接口 + install 全流程 + slug 锁 + Agent 锁
```

注册（`common/server/app.ts` 的 `createRouter([...])`；`http.ts` 只放 `ApiDependencies.market?` 类型，且要同步 `common/server/api-deps.ts` 的 `PLATFORM_DEP_KEYS` 与 `common/tests/platform-wiring.test.ts`）：

| 路由 | 作用 |
|---|---|
| `GET /api/market/config` | `{enabled, baseUrl, lastFetchedAt}`。**disabled 时也必须返回**（否则开关不可逆） |
| `PUT /api/market/config` | `{enabled:boolean}` → 写 `runtime/settings.json` 的 `market.enabled`（与 `engine/settings/global.ts` 一个设置域一份文件一致） |
| `GET /api/market/agents?q&sort&cursor` | 代理列表；逐项注入 `installed/updateAvailable/installing`；无 q 无 cursor 时刷新缓存；失败可回缓存（带 `stale:true, fetchedAt`） |
| `GET /api/market/agents/:slug` | 代理详情 + 本机安装信息 |
| `POST /api/market/agents/:slug/install` | 一站式安装（下） |

### 4.3 安装编排（唯一写路径）

```text
body: { onConflict?: "rename" | "replace" | "abort" }   // 省略 = "abort"（探测式，见第 7 步）
 0 开关/Agent 锁校验（锁：slug→installedName 与 body.name 都要过 agent-lock 的 targetedAgents）
 1 取详情（展示与前置闸：priceCents、size、hasScripts、scriptFiles[]）
     priceCents>0 → 402 payment_required（前端此时已是禁用态，这是二道闸）
     ⚠ 这里**判不了同名**：上游 manifest 是包体检摘要，没有身份名（见 §4.2）
 2 换令牌 POST …/download → {url, sha256, size}
 3 本机空间自检：可用空间 < size×2.5 → 409 market_no_space（不写下半个包）
 4 流式下载到 mkdtemp()（非长期目录），边写边 createHash("sha256")；
    实收 > 512MB 或 ≠ size → abort + 删包（早停）
 5 比对**令牌响应里的 sha256**：
     ├ 一致 → 继续
     ├ 不一致 → 删包 + 500 market_checksum（附期望/实际前 12 位，**不提供跳过校验**）
     └ 同 slug 重装时：与 installs.json 里旧 sha256 比，version 未变而 sha 变了 → 拒装 + 提示联系发布者
 6 本机自扫包内可执行文件清单（skills/ 下 .sh/.bash/.py/.js/.mjs/.ts/.bat/.ps1/.rb/.pl 与 ELF/MZ）
    → 作为「含脚本」确认框的真实内容（上游 hasScripts 只作提示）
 7 importAgentPack(tmp, { onConflict, restoreState:false, knownConnectionIds })   // knownConnectionIds 必传
     ├ 成功 → 写 installs.json（键 `baseUrl|slug`，记 version/sha256/installedName/installedAt）
     ├ 409 冲突（`onConflict` 省略，即探测式 abort）→ 409 `market_conflict`，让用户选「改名安装 / 替换 / 取消」
     │   **包不删**：留在 `market/tmp` 并把句柄 `pending` 随 409 返回（TTL 30 分钟，进程重启即失效）；
     │   用户选完带 `{onConflict, pending}` 重放 → 跳过第 2~5 步，直接用同一个包，**不会下第二遍**；
     │   句柄失效 → 400 `market_pending_gone`，界面自动重放一次不带句柄的请求（重新下载）。
     └ 其它失败 → 409 `market_import_failed`（原样透出原因）
 8 finally 删 tmp 包（冲突留下的那份由 `pending` 管，成功/过期时才删）
```

**为什么默认是 `abort` 而不是 `rename`**：`abort` 与 `rename` 在**不冲突时完全等价**（都按包里的名字装），
只在真撞名时分开——`abort` 停下来问人，`rename` 悄悄造一张 `demo-2`。默认值不该替用户做「多造一张卡」
这种决定，所以省略参数时用 `abort`；用户看到弹窗后，**推荐项是「改名安装」**（不动已有的那份），
「替换」必须显式点且写着后果。

**为什么安装不在浏览器做**（对产品方案的一处修正）：浏览器算完 sha256 再上传，服务端仍必须再校验（上传方向的字节与结果都不可信）→ 双份工作不增安全；512MB 包在浏览器内存里搬一遍不可接受；只有服务端一处出口能统一走用户代理。

**并发**：`Map<slug, {promise, onConflict}>` —— 同 slug 同 `onConflict` 复用进行中的 Promise；`onConflict` 不同返回 409 `market_busy`（不能把「替换」的意图换成「改名」的结果）。登记 promise 再 await，`finally` 只在同一 promise 时删除。

**前端超时**：install 请求不走 `REQUEST_TIMEOUT_MS=8000`，单独用 `INSTALL_TIMEOUT_MS=10min`，且**不自动重试**；超时/断网文案为「安装仍在后台进行，稍后刷新市场查看」。进度用上游 `size` 与本机已收字节算百分比（服务端把 `installing` 的 `{slug, received, total}` 注入列表响应，前端重进页面也能接着看）。

### 4.4 存储（三个位置，一套规则，**不引入 SQLite**）

| 路径（`<runtimeRoot>/market/`） | 内容 | 规则 |
|---|---|---|
| `cache.json` | `{fetchedAt, baseUrl, items[]}`，**只存「无 q、无 cursor」的第一页** | 仅离线回落；`writeFileAtomic`；`baseUrl` 不符即失效；**永不冒充搜索结果** |
| `installs.json` | `{"<baseUrl>|<slug>":{version, sha256, installedName, installedAt}}` | 只用于展示「已安装/可更新」；注入时**以 `/api/agents` 里真有 `installedName` 为准**，对不上当未安装并清条目 |
| `market/tmp/` | 下载中的包 | 每次 install 前扫一次 >24h 残留（照 `transfer.ts:596-610` 的 `sweepStalePackDirs` 模式），失败静默 |

- 包不长期保留（重装就再下一次）；`market/packs` 重装缓存放 P2。
- 缓存/installs 都是「删了不影响正确性」的派生数据。
- `updateAvailable` 用**数值 semver 比较**（抽一份共享 util；仓库里已有两份私有 `compareVersion`，不再复制第三份），必须有 `1.10.0 > 1.9.0` 用例。

### 4.5 界面（列表 + 详情）

列表 `#/market`：

```text
[topbar：品牌 … 市场 | 导入智能体 | ＋创建]
[← 我的智能体]  市场                      [搜索 260px] [排序▾ 复用 .catalog-sort-trigger]
[异常时：.notice 一行（离线 + 抓取时间 / 校验失败 / 服务不可用）/ 折叠「详情」放错误码]
.catalog-grid  （market 卡）
[加载更多]（nextCursor 非空时）
.home-footer
```

卡片（**不复用 `AgentCard`**，否则族色与菜单语义会串）：

- 复用 `.tile` 的尺寸体系（卡高 200 / 内边距 18 / 圆角 16 / 头像 36 / 名 16-700 / 摘要 13 / meta 11），新增 `.tile-market-*`；
- **不上族色**：市场卡一律中性 `--border`，hover `--border-strong`（族色微光是「本机 agent」的识别系统，混用就分不清哪些已经在本机）；
- 摘要 2 行 clamp（200px 高度要给动作行留 32px）；meta 11px `tabular-nums`：`4.2 MB · 12 次下载`（免费不写「免费」，那是默认值）；
- 标签最多 2 枚 + `+N`（264px 卡宽扣掉头像与内边距只剩 ~190px）；
- 状态 chip 用 `.tile-badge`：`已安装 v1.0.0` / `可更新 → v1.1.0` / `含脚本`；
- 搜索 300ms debounce 打服务端 `q=`，**不做本地过滤**；排序复用现有下拉（同一 app 里不许有两个「排序」形状）；
- 重拉时保留旧卡 + 网格 `opacity:.6`（不要每敲一个字闪白）；只有首屏给骨架。

详情页：返回条 → 标题区（图标 48 / 标题 20-700 / 摘要 / meta）→ 动作**标题行右上** → 含脚本警示块（琥珀 `.is-warn`，不用红色）→ 正文 `Markdown` → changelog + 最新版本信息（`versions[]` 表放 P2）→ 来源链接「在市场网页打开」。

五态按钮（卡片内 32px，详情 38px；焦点 `outline:2px solid var(--text)`）：

| 态 | 样式 | 文案 | 行为 |
|---|---|---|---|
| 未安装 | 实心 `--accent` | 安装 | 每卡至多一个实心按钮 |
| 安装中 | 灰阶 + 14px 旋转环 + `aria-busy` | 安装中… 42% | 禁点；给百分比（512MB 上限下 spinner 不够） |
| 已安装 | 描边 + `Check` | 已安装（版本在 meta 行） | 可聚焦，hover 不许突变成「卸载」 |
| 可更新 | 琥珀 `--warn-soft` + `ArrowUpCircle` | 可更新 | 点击先确认后果，绝不直接 replace |
| 付费 | 灰阶 + `Lock`，`aria-disabled` 但可聚焦（`aria-describedby` 说明） | 付费 | 不隐藏、不用红——付费不是错误 |

颜色纪律：一屏里彩色按钮数量 = 此刻可执行的动作数；`已安装/安装中/付费` 一律灰阶。

文案纪律：用户可见区禁止出现 `sha256 / token / 410 / 402 / market_checksum / CDN`；这些进折叠「详情」。失败后按钮变「重试安装」，不回落到「安装」。

| 场景 | 呈现 | 文案要点 |
|---|---|---|
| 离线有缓存 | 正常网格 + `.notice` | 「离线，显示 11-05 12:10 抓取的 2 个 Agent」+ 重试（**必须带时间**） |
| 离线无缓存 | 空态 | 「市场连不上」+ 重试 + 「内网可在设置里换成自建地址」 |
| 搜索无结果 | 复用 search/clear | 「没搜到「<q>」」+ 清空 + 「只搜标题、摘要与标签」 |
| 上游只有 2 件 | 正常网格 | 禁止任何「空/异常」装饰：少 ≠ 错 |
| 已下架 404 | 详情整页 | 「这个 Agent 已下架或不存在」+ 回市场 +（本机已装则）「本机副本不受影响，可以继续用」 |
| 冲突 409 | 三张 `.choice-card` | 「本机已有同名 Agent」；三项各写后果；焦点默认「改名安装」（破坏性最小的那个）；服务端同时回一个 `pending` 句柄，选完之后复用已下好的包，不再下载第二遍 |
| 校验失败 | 就地，按钮变「重试安装」 | 「下载内容校验失败，已丢弃，请重试」（**必须有「已丢弃」**） |

### 4.6 开关

`runtime/settings.json` 的 `market.enabled`（默认 true）。设置页「市场」段给正向 checkbox「显示市场」，同段显示 `baseUrl` 与「上次成功拉取时间」，并注明请求都由本机平台代发。

关闭后：**入口不渲染**（顶栏那枚链接与目录空态里那条文字入口同时消失，它们是去市场的全部入口）→ list/detail/install 返回 403 `market_disabled`。`#/market` 深链**不重定向**，就地显示关闭态（一句说明 + 「开启市场」按钮）：书签与旧链接因此不会变成一次无声失败，也省掉一个临时通知通道。**`GET /api/market/config` 仍可读**（否则开关不可逆）。

`VITE_MARKET_BASE_URL` **不做**（构建期与运行期两个真相，还会把内部地址打进前端）。

## 5. 安全、合规与隐私边界

1. **不做安全承诺**：市场只做静态拒收（路径穿越/私钥/ELF-MZ/zip bomb/超限/缺 `repo.bundle`，`hub/hub/cli.py:inspect_pack`），**不做恶意代码分析、不做沙箱**。UI 明示 + 用户确认；文案禁出现「已审核 / 安全 / 无病毒 / 官方认证」。
2. **sha256 只能查传输损坏，不是防篡改**：校验值与包同源下发（同一 TLS 通道），中间人可同时改两者。写死这句话；本版不做签名。
3. **不可远程删除/篡改**：下架对已装副本无影响；`installs.json` 只用于显示。
4. **覆盖是可逆但会「看不见」的破坏**：replace 把旧工作区（含 sessions/memory/attachments）移到 `.replaced-*`，界面上不可见。确认框必须写清，结果里给出备份路径 + 一句清理提示；连续更新不得无限积累（P1 只提示，P2 加清理入口）。
5. **隐私（需人批准后生效）**：访问市场会向 `MARKET_BASE_URL` 发送 IP、UA、检索词、请求的 slug 与时间；**不上传任何 Agent 内容、会话、记忆**。要点：目的与依据（分发/防滥用/聚合统计，GDPR 6(1)(f)）、保留期（访问日志 30 天；`downloads.ip_hash` 目前永久存 → 要求后端加 90 天清理）、**跨境**（服务器在境内）、权利与联系邮箱。EULA 补：市场是分发通道，包由发布者按其随包许可提供；不审核代码、不保证安全、不做沙箱、含脚本会在用户机器执行；覆盖安装会移走旧版（含会话与记忆）；无远程删除能力。
6. **出站只有一条路**：全部服务端发（`fetch` + `applyOutboundNetwork`），UA 固定 `Proto-Agent/<version> (<platform>)`；界面永不直连。
7. **速率**：进入页面才拉、手动刷新、零轮询；不做 detail TTL。安装按钮冷却 + 全局并发上限 2。

## 6. 改动清单

```text
新增  common/engine/market/client.ts          上游 fetch（UA/超时/错误映射/URL 拼接）
新增  common/engine/market/store.ts           cache/installs（writeFileAtomic）/对账/tmp 清理
新增  common/server/routes/market.ts          路由编排 + install 全流程 + slug 锁
新增  common/ui/src/views/market.tsx          列表页
新增  common/ui/src/views/market-detail.tsx   详情页
新增  common/ui/src/agents/MarketCard.tsx     市场卡（复用 .tile 尺寸体系，不套族色）
新增  common/tests/market-client.test.ts
新增  common/tests/market-store.test.ts
新增  common/tests/market.test.ts             路由/安装（stub 上游，不打线上）
改动  common/engine/agent/atomic-write.ts     （若缺）导出给 market 复用 → 否则直接 import 现有导出
改动  common/engine/version.ts（或现有 util）  抽共享 semver 比较（1.10.0 > 1.9.0）
改动  common/server/http.ts                   ApiDependencies.market? + ApiError 增可选 code
改动  common/server/router.ts                 error 响应带出 code
改动  common/server/app.ts                    注册 market 路由
改动  common/server/platform.ts               构造 MarketClient/MarketStore（照 NetworkStore/AgentUiStore）
改动  common/server/api-deps.ts               PLATFORM_DEP_KEYS 同步
改动  common/server/agent-lock.ts             targetedAgents 加 market 分支
改动  common/tests/platform-wiring.test.ts    守护新依赖
改动  common/ui/src/route.ts                  HomeView + Route.market + parse/format
改动  common/ui/legal.test.ts                 路由往返断言 + 法务版本断言
改动  common/ui/src/app.tsx                   路由分发 + 进入页面才拉 + install 结果弹窗（复用 MessageDialog）
改动  common/ui/src/agents/AgentCatalog.tsx   顶栏入口（在 home.tsx 的 topbar-actions）+ 空态与末格入口
改动  common/ui/src/views/home.tsx            topbar-actions 加「市场」
改动  common/ui/src/views/settings.tsx        「显示市场」开关 + baseUrl / 上次拉取时间
改动  common/ui/src/api.ts                    api.market.{config,setConfig,list,detail,install}（install 独立 10min 超时、不重试）
改动  common/ui/src/types.ts                  MarketItem/MarketDetail/MarketInstallResult
改动  common/ui/src/i18n/{dict.zh,dict.en}.ts 文案（zh/en 成对，有守卫测试）
改动  common/ui/legal/privacy.{md,}            见 §5.5（需人批准）
（产品方范围，本 PR 不动）hub/ 的 license 元数据、hasScripts 三态、上架可导入性预检
```

## 7. 验证方案（先定验收，再动代码）

| 层级 | 判据 | 方式（vitest + 本地 stub 上游） |
|---|---|---|
| 契约 | 列表参数透传、cursor 透传、`nextCursor` 判末页、`422 detail` 与 `error.code` 都能解析 | `market-client.test.ts`（真 HTTP stub 上游） |
| 令牌生命周期 | 取包 410 → 重换一次令牌后成功；连续两次 410 则放弃（不无限换） | 同上 |
| 完整性 | 超上限（实收 > `maxBytes`）立刻中止；实收 ≠ 令牌 `size` → `market_incomplete`；`sha256` 与令牌一致 | 同上 |
| 错误映射 | 402 / 404 / 5xx / 422 / 连不上（`market_offline`）都映射成本地码 | 同上 |
| 存储 | 原子写读回一致；写坏/结构不对当没有；记录键带基址；>24h tmp 清理（24h 内的留着） | `market-store.test.ts` |
| 对账 | installs↔`/api/agents`：本机删掉那个 Agent → 列表回「未安装」并清条目 | 同上 |
| 安装正确性 | 真包（`exportAgent` 产）装成；`installs.json` 记 version/sha256/installedName | 同上 |
| 冲突语义 | 无参数且撞名 → 409 `market_conflict`（包已下、未落地）；`rename` → 两份并存；`replace` → 旧目录进 `.replaced-*` 且路径随结果返回 | 同上 |
| 撞名复用 | 带 409 回的 `pending` 重放 → 仍只有 1 次下载、`market/tmp` 用完即空；句柄不认识 → 400 `market_pending_gone` | 同上 |
| 冲突语义 | 省略参数且**不撞名** → 按原名装、不多造 `-2`（`abort` 与 `rename` 在无冲突时等价） | 同上 |
| 内容变更 | 同 version 而 sha 与 `installs.json` 不符 → 409 `market_tampered` | 同上 |
| 开关 | 默认开启；关掉后 `GET config` 仍可读；列表 403 `market_disabled` | 同上 |
| 详情 | 包体检摘要里的 `scriptFiles`/`assetFiles` 透给界面 | 同上 |
| 真链路 | `MARKET_LIVE=1` 打**真市场**：列表字段自洽（`free === priceCents===0`）、下免费包、sha 与令牌一致、真装成且含 `skills/self-improve/SKILL.md` | `market-live.test.ts`（默认跳过） |
| 同源守卫 | `common/tests/platform-boundary.test.ts`：core 不得直接读 `process.platform`（UA 里的平台名走 `platforms/index.ts`） | 已有守卫 |
| 不回归 | `npm run typecheck && npm test` 全绿；目录页签/分组/导入导出行为不变 | 平台真跑 |
| 单测卫生 | 断言测试目录内不出现 `putongagent.com` | grep 守卫 |

验收人：用户（真机点一次安装）。

## 8. 需人批准 / 依赖双方

1. **法务文本改动是全员重新同意事件**（`legal-acceptance.json` 逐份比 `updated`；改正文必须同步 website 源 + 应用内中英各一份 + `legal-lock.mjs`，否则 `legal.test.ts` 红）。v2 **不含**法务改动，单独立一轮，由用户批准后与产品方同版发布（避免用户被连弹两次）。P1 上线前的折中：界面上「市场会在访问时向 putongagent.com 发送请求」的提示 + 详情页隐私段落。
2. **产品方（hub）待补**（不阻塞 P1，但要在设计里写明是依赖）：`agents` 表加 `license_spdx`/`rights_attested_at`/`third_party_notice`；`hasScripts` 改三态 + bundle 解析失败即拒收；`add-pack` 加上「包内有 `skills/self-improve/SKILL.md`」的可导入性预检（否则会出现能上架、装不上）；`downloads.ip_hash` 保留期清理。
3. **`hub/README.md` 的悬空引用**（三份不存在的设计文档）属产品方文档，**不混进本 PR**。

## 9. 分期

- **P1（本次）**：入口（顶栏 + 两处文字补偿）+ 列表 + 详情 + 一站式安装（探测式：不冲突按原名装，冲突时让用户选，推荐改名）+ 已安装/可更新状态 + 402/离线/校验失败 + 开关 + 单测与真链路验收。
- **P2**：重装缓存、版本历史表、清理旧备份入口、私有市场多源、「报告这个包」（复用 `/api/feedback`，自动带 slug+version）。
- **不做**：付费购买、上传上架、评论举报、自动后台更新、签名校验、本地 SQLite。

## 10. 已定案的开放问题

| 问题 | 裁决 | 依据 |
|---|---|---|
| 入口形态 | 顶栏「导入智能体」左侧 + 空态/末格两处文字入口 | 页签行是滚动胶囊且是筛选语义；纯图标可发现性≈0 |
| 装完是否自动打开 | 不自动；按钮就地变「已安装」+ 卡片常驻「打开」文字链（3 秒 toast 不算反馈） | 连装是常态；新装 Agent 常缺连接，自动跳过去第一屏就是报错 |
| 缓存 | 保留第一页离线快照（带 `fetchedAt`），永不冒充搜索结果，不参与「已安装」计算 | 离线至少能看到上次见过的商品名 |
| 同名预检 | **改到达后判**：上游 `manifest` 是包体检摘要、没有身份名，下载前判不了；`onConflict` 省略时用 `abort` 探测，撞名才 409 让用户三选（改名安装 / 替换 / 取消），推荐项「改名安装」。撞名时包留在 tmp 并返回句柄 `pending`，选完直接复用——**不重下**（TTL 30 分钟，重启失效则回 400 让界面重来） | 覆盖不可逆；提前判重名做不到（契约没有名字），静默造 `-2` 或静默覆盖都不该由默认值决定；而让用户为一个几百 MB 的包等两遍纯属浪费 |
| 市场开关 | 设置页正向 checkbox，存 `runtime/settings.json`，disabled 时 config 仍可读 | 否则开关不可逆 |
| 排序控件 | 复用现有 `.catalog-sort-trigger` 下拉 | 同一 app 不许有两个「排序」形状 |

## 11. 账号与交易（P2 前置，2026-11-05 与产品方对齐）

P1 只做「免费商品浏览 + 安装」。要支持**作者上架**与**付费购买**，先得有账号——两边已于 2026-11-05 对齐契约，契约正文由产品方维护，平台侧只依赖字段名：

- 契约文件：`产品发布和运营/artifacts/market-api-contract-v1-2026-11-05.md`（本机路径 `<dataRoot>/agents/产品发布和运营/artifacts/`）；**冻结 11-11**，之后只增不改。
- 登录：邮箱一次性验证码（不做密码/注册/OAuth）。token 是 43 字符不透明串，库里只存 sha256，TTL 30 天不滑动。
- 上传：`multipart/form-data` 直传（存储仍是本地盘），先拿 `uploadId` 再建商品——包坏了不会在库里留下半个商品；拒收规则 = 现有 `inspect_pack()`。
- 付费边界两个码：`401 unauthenticated`（没登录）/ `402 payment_required`（登录未购）；退款撤销后 `403 not_entitled`。**402 语义不扩大**，否则前端会「买过了还提示要买」。
- 下单必须带 `refundAcknowledged: true`（虚拟商品不支持无理由退货的显式确认，服务端落 `refund_ack_at` + audit）；缺了 400 `refund_not_acknowledged`。
- 支付：本期唯一 `pay.type=qrcode`（支付宝当面付），二维码由**客户端本地渲染**，`redirect` 是留位。支付资质目前没有 → 先走兑换码 `POST /api/v1/redeem` 过渡，登录/订单/凭证/下载全链路照常可测。
- 账号态存 `<dataRoot>/runtime/market/session.json`（0600，平台代持，浏览器不落 localStorage）；`install-id` 同目录。**不在任何 Agent 工作区内**，因此不会随 `exportAgentPack` 外流（导出排除清单见 `engine/agent/workspace.ts:33-78`、`transfer.ts:144`，不含 `runtime/`；我会加断言防止误放）。

分工：auth / uploads / 作者接口 / orders / entitlements / redeem / download 改造 / 支付宝 client / 审核 CLI 全在 hub（产品方）；平台侧做登录、提交、购买、已购列表四处 UI 与对应的契约测试。

正式域名是 `https://putongagent.com`（域名与站点归产品方，平台侧只用 `MARKET_BASE_URL` / 设置页填写，不写死别的域名）。

时间线（产品方）：11-06 测试实例 `https://putongagent.venyao.cn`（8101 + 独立库，含 2 个测试商品、2 个兑换码、1 个作者账号、仅测试实例存在的模拟支付路由）+ 邮件通道与 auth；11-08 上传与作者接口；11-10 orders/entitlements/redeem/download 改造；11-11 契约冻结。

待人类拍板：① 分成 `revenue_share_bp=7000`（作者 70%，自营记 0）② 退款客服邮箱是否建 `market@venyao.cn` ③ 支付宝企业账号与对公账户现状 ④ 合规文本（用户协议账号章/交易章、作者协议、隐私增补、详情页「虚拟商品不支持无理由退款」）——**法务文本改动需人批准**。

## UI 走查（2026-11-05 之后的一轮视觉返工）

起因：用户反馈「市场界面丑」。根因不是审美，是**样式失效**——旧 `market.css` 里写了 `--text-primary` / `--surface-raised` / `--border-subtle` / `--text-tertiary` 四个**不存在**的令牌（真实令牌在 `common/ui/src/tokens.css`：`--text`、`--surface-2`、`--border-soft`、`--text-muted` 等）。CSS 变量取不到值又没有回退时，整条声明作废：于是卡片没有边框、标题颜色掉回浏览器默认黑、次要文字没层次，看起来就是「没做完」。

返工口径（只动 `views/market.tsx` + `views/market.css`，接口与状态逻辑不动）：

- **复用目录页的视觉语言**而不是另起一套：网格用 `.catalog-grid`，卡片沿用 `agent-catalog` 的族色体系（`agents/appearance.ts` 的 `tintForName(slug)` + `tintVars()` → `--tile-tint/--tile-accent/--tile-ink/--tile-ring/--tile-glow`）。同一个商品在市场里和在目录里是同一个颜色，用户不必学两套。
- 头像不用图标库硬编码，按 slug 哈希从 6 个 lucide 图标里取一个，配合族色底；长标题单行省略、不换行。
- 页头：搜索框自绘（带清除键）、排序改自绘分段控件（原生 `<select>` 在深色/浅色皮肤下样式不可控）、刷新按钮加载时转圈。**页头右侧 `flex-wrap: nowrap`**：之前允许换行，实测宽度不足时搜索框独占一行、排序掉到第二行，看起来像两排互不相干的按钮；窄屏（≤640px）才换行并让搜索独占一行。
- 状态 chip 分四色（免费/付费/已安装/有新版本），付费商品不再额外挂一枚「付费」chip——右下角那个禁用按钮已经说了同一句话。
- 详情弹窗：弹窗标题只写「详情」（商品名在下面的头图里，写两遍像两行标题）；顺序是头图 → 元信息 → 脚本警告 callout → 版本列表 → 能力/用法。
- 动效一律带 `prefers-reduced-motion` 关闭；骨架屏 shimmer 同理。

验证方式：本机 mock 数据 + vite 预览 + headless Chrome 截图（1360×1000 与 700×900 各一张），逐项核对对齐、换行、截断与窄屏表现；`npm run typecheck`、`node common/scripts/build-ui.mjs`、`npm test`（2202 passed）全绿。
