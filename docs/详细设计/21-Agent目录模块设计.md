# Agent 目录模块设计

> **状态：** 定稿（v4：分组以「页签」形式回归）　**范围：** 首页「全部 Agent」独立的展示模块（`common/ui/src/agents/`）

## 1. 定位

把首页的 Agent 列表从「home.tsx 里的一段网格」抽成一个**独立模块**：负责 Agent 的**展示与组织**，不负责创建/对话/运行时。

```text
数据层（平台所有）   <runtimeRoot>/agent-ui.json  +  agent-ui/backgrounds/
接口层              /api/agent-ui/*  （展示元数据） + /api/agents/:name/description
展示层              common/ui/src/agents/   （工具栏 + 网格 + 编辑弹窗）
```

元数据（展示名/背景图）是**展示层信息**，不进 Agent 的 git、不随导出/继承走；避免「改个背景图把工作区弄脏」。描述是 Agent 自己的信息，仍写 `manifest.yaml`。

**可迁移性取舍（明确接受）：** 描述写入 `manifest.yaml`，随 fork/导出走；展示名、背景图留在平台 `runtimeRoot`，**不随导出/继承走**。同一屏「编辑信息」三个字段只有描述可迁移——这是刻意的：展示名/背景图若进 Agent git，就会因为「换个背景」挡住 fork/export。

数据文件：

```json
{
  "groups": [{ "id": "g_ab12", "name": "开发", "order": 0 }],
  "membership": { "自开发agent": ["g_ab12", "g_cd34"] },
  "agents": { "自开发agent": { "displayName": "自开发", "background": "bg_ab12.png" } }
}
```

> **分组语义（v5）**：不是手机文件夹（点进去看），而是**页签/标签**——「全部」页签始终在第一个，其余每个分组一个页签，页签右端一个「＋」新建分组。选中某页签只筛出该组成员。**一个 Agent 可以同时在多个组**（`membership` 的值是组 id 数组），卡片菜单里勾选式加/退，一次只动一个组；没有组的 Agent 只在「全部」里出现。读严格：`membership` 里指向不存在的组会被丢弃，不让 Agent 掉进「幽灵组」；老格式（单个字符串）读时归一成数组，**升级不需要数据迁移**。
>
> 分组是**平台 UI 的元数据**，不进 Agent 工作区、不随 fork/导出走，所以 Agent 自己翻文件永远查不到它。要让 Agent 知道「我在哪个组」，用只读 CLI（见 §4）或 `GET /api/agent-ui/agents/:name/groups`，**不要**把分组写进 manifest / 提示词：那是会变的展示元数据，写进去既挡 fork 又让提示词缓存整段失效。

## 2. 四个功能

### 功能 1：网格密度

- **现状**：`grid-template-columns: repeat(3,1fr)`，卡片 `min-height:235px`。
- **方案**：新模块用独立类 `.catalog-grid`：`repeat(auto-fill, 220px)` + `justify-content: start`，卡片固定 **220×176**，桌面一行 4–6 个；窗口变窄只减少列数，卡片尺寸不变。
- **为什么是固定 200px 而不是 `minmax(200px,1fr)`**：`1fr` 是拉伸——`auto-fill` 只决定列数，剩余空间被平均分给每列。窗口变窄列数掉一档时，剩下的卡片会吃掉腾出的空间而变宽（“缩小窗口卡片反而变大”，且 `h1` 用 `clamp(…4vw…)` 随窗口缩小，对比更明显）。固定轨道后窄屏只减列不改尺寸。
- 卡片高度固定 176px、`height` 而非 `min-height`，行与行高度一致；`.tile-body` `flex:1; overflow:hidden` 吸收内容差异（菜单 `.menu-panel` 在 `.tile-body` 之外，不受裁剪影响）。
- **每个 Agent 的默认背景色**：无自定义背景图时，卡片底色由名称哈希映射到一组柔和色调（`--tile-tint` / `--tile-accent`，见 `AgentCard.tsx` 的 `tileTint()`），稳定且同类卡片不再同色；上传了背景图则图覆盖底色。
- **必须同时做**：删掉 `styles.css` 里旧的 `.agent-grid` 规则及其在 `@media(max-width:1050px)` / `@media(max-width:720px)` 中的覆盖（`repeat(2)` / `1fr`）。否则新网格在 ≤1050px 会被打回一行 2 个（旧类名残留即会复现该问题）。
- 卡片改为「头像/背景 + 名称 + 一行描述（clamp 2 行）+ 悬浮态次要信息」；版本/模型、导出/锁/删除收进「…」菜单。

### 功能 2：分组页签

- **方案**：工具栏左边一排页签：**「全部」固定第一个 → 各分组 →「＋」新建**；右边是搜索与排序（见功能 3）。
  - 新建／重命名用 `window.prompt`，删除分组用 `window.confirm`（与现有弹窗风格一致，不额外造弹窗）。
  - 重命名／删除入口在**列表区的分组标题行**（选中某个分组时才出现两枚小图标），不挤在页签里。
  - 删除分组只解散分组，组内 Agent 变成未分组，不删 Agent。
  - 每个 Agent 的归属在卡片「…」→「加入分组…」（勾选式：勾着的就是已经在的组，点一行只切换这一组）/「退出所有分组」/「新建分组…」里改。
  - 选中的页签写 `localStorage`（`catalog.group`，默认 `all`）；选中的组被删掉时渲染期即回退「全部」（不白屏）。
- **取舍**：一个 Agent 至多属一个组（手机文件夹语义），不做「多标签」。

### 功能 3：搜索 + 排序

- **方案**：工具栏一个搜索框 + **一个排序下拉框**，纯前端（列表已全量加载，不加后端搜索接口）。
  - 布局：搜索结果留在右端（与功能 2 的页签分属两簇：页签贴左、控件贴右），页签再多也不挤走控件。
  - 搜索：匹配 展示名 / 身份名 / 描述，实时过滤。搜索框定宽（≤260px），不独占整行。
  - 排序：下拉框（原生 `select`，键盘/移动端原生控件可用）**`最近` / `最新` / `名称`**（默认 `最近`）。
    - `最近`（最近使用）：按该 Agent **最近一次会话写入时间**倒序（`GET /api/agent-ui` 返回的 `activity`，取 session 文件 mtime，只 stat 不解析）；从未用过回退创建时间。
    - `最新`（最新创建）：按工作区目录创建时间（`createdAt`，目录 birthtime）倒序。
    - `名称`：按展示名 / 身份名。
  - 时间戳是「列表怎么排」的展示层派生数据，由 `/api/agent-ui` 的 `stats()` 现算；**不进 Agent 资产**。
  - **v1 不做手动拖拽排序**（见 §4），故不存在 `order` 字段。
- 搜索词、排序方式写 `localStorage`，刷新后保留（旧值 `default` 自动迁移到 `最近`）。

### 功能 4：编辑信息（名称 / 描述 / 背景图）
- **方案**：卡片「…」→ 编辑弹窗。
  - **名称**：改**展示名**（`displayName`）。优先级：`displayName`（非空）> 现有 `agentLabel()` 兜底（`meta-agent`→「元智能体」）> 身份名。只影响卡片显示，不动身份/目录名/会话引用；清空即回退兜底。
  - **描述**：写 `manifest.yaml` 的 `description`（read→spread→write，保留 `foundation` 等字段），用 `commitPaths([".agent/manifest.yaml"])` **只提交该文件**（与 `setRuntime` 同范式，不与 Agent 自进化抢 index）。
  - **背景图**：上传/移除，存 `agent-ui/backgrounds/`；文件名唯一（`bg_<random>.<ext>`），列表返回其 URL 做缓存失效。
- 设了密码的 Agent，以上写入前要求先解锁——**由 `agent-lock.ts` 统一拦截**（见 §3）。

## 3. 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/agent-ui` | 读展示元数据（分组、成员关系、每 Agent 的展示名与背景图 URL，以及排序用的 `createdAt` / `activity` 时间戳） |
| POST | `/api/agent-ui/agents/:name` | 改展示名，body `{ displayName: string \| null }`（null/空=清除） |
| POST / DELETE | `/api/agent-ui/agents/:name/background` | 上传（raw body，≤5MB，png/jpeg/webp/gif，按魔数校验）/ 移除 |
| GET | `/api/agent-ui/backgrounds/:file` | 出图（`immutable` 缓存头；严格校验文件名无路径分隔符） |
| POST | `/api/agent-ui/groups` | 新建分组，body `{ name }`（去空白后 1–40 字；重名 409） |
| PATCH | `/api/agent-ui/groups/:id` | 重命名分组，body `{ name }`（组不存在 404、重名 409） |
| DELETE | `/api/agent-ui/groups/:id` | 删除分组（成员转为未分组） |
| POST | `/api/agent-ui/membership` | 成员关系，body `{ agent, groupId: string \| null, action?: "add" \| "remove" }`（缺省 `add`，空串 400，未知 action 400；`groupId: null` = 退出所有组），返回整份 `AgentUiData` |
| GET | `/api/agent-ui/agents/:name/groups` | 自查：该 Agent 在哪些组 + 每个组还有谁（含显示名）；只读、不过锁 |
| POST | `/api/agents/:name/description` | 改描述（写 manifest + 单独 commit） |

**锁校验（必做）**：`agent-lock.ts` 的 `targetedAgents()` 里的 `agent-ui` 分支：
- `/api/agent-ui/agents/:name/...` → 目标 `:name`；
- `POST /api/agent-ui/membership` → body 里的 `agent`；
- `/api/agent-ui/groups/:id` 的写操作（PATCH/DELETE）→ 该组**全部成员**（任一成员锁定即整组要解锁）；
- `GET /api/agent-ui`（列表读）保持开放（与 `GET /api/agents` 列表一致）。

**存储**：`AgentUiStore` 宽松读、损坏回退；写用 **temp+rename 原子写 + 进程内串行队列**（参照 `AgentPasswords`，而非 `NetworkStore` 的裸写——改名与上传背景可能并发触发）。

**清理**：删除 Agent 时同步清 `agent-ui.json` 里的 `agents[name]`、`membership[name]` 及其背景图文件，避免同名重建/导入继承旧外观与旧分组。

## 4. 代码落点

```text
common/engine/agent/ui-store.ts         # AgentUiStore + 背景图魔数校验（宽松读、原子+串行写、损坏回退）
common/server/cli/groups.ts             # 分组自查 CLI（只读；`node dist/common/server/cli/groups.js [--agent X] [--group 组名|id] [--json]`）
common/engine/agent/repository.ts       # AgentRepository.setDescription(写 manifest + commitPaths)
common/server/routes/agent-ui.ts        # 上述接口
common/server/main.ts                   # 把 platform.agentUi 装进 apiDeps（手动装配，漏了就 503「store is not configured」）
common/server/agent-lock.ts             # targetedAgents 增加 agent-ui 分支
common/server/routes/agents.ts          # 删除 Agent 后清理 agent-ui 元数据
common/ui/src/agents/                    # 模块 UI
  AgentCatalog.tsx   AgentCard.tsx   AgentEditDialog.tsx   AgentCatalog.css
common/ui/src/views/home.tsx             # 瘦身为 顶栏 + 导出入弹窗 + <AgentCatalog/>
styles.css                               # 删除旧 .agent-grid 规则与两处媒体查询覆盖
```

## 5. 不做

- 不做身份改名（重命名目录、迁移会话/渠道/定时任务引用）。
- 不做「一个 Agent 属多个组」（多标签）——分组是手机文件夹语义，至多一个组。
- **不做拖拽排序**（v1 排序只有「最近/最新/名称」；`agents[].order` 与拖拽一并延后；分组的 `order` 只用于决定页签先后，目前按创建顺序）。

## 6. 验证

- 后端单测：`ui-store`（宽松读/损坏回退/原子写/串行、分组建改删与成员关系）、背景图魔数校验与非法文件名、删 Agent 清理元数据与分组、`agent-ui` 组/成员路由、`agent-lock` 对 `agent-ui` 写路径的拦截。
- 前端：typecheck + UI build；冒烟——密度（≤1050px 不再变 2 列）、分组页签筛选与新建/重命名/删除、搜索/排序（控件贴右）、移入/移出分组、编辑展示名/描述/背景图、锁定 Agent 编辑需解锁。
- a11y：卡片沿用「容器 `role=button` + 内部按钮」现状（已记录为待收敛 smell），新「…」菜单按钮保持可聚焦、`aria-label` 完整。
