# Agent 命名：身份名与显示名

## 两层名字

| | 身份名（identity） | 显示名（display） |
| --- | --- | --- |
| 存在哪 | 工作区目录名 + `.agent/manifest.yaml` 的 `name` | `.agent/manifest.yaml` 的 `display_name` |
| 能不能改 | 不能（改了等于换一个 Agent） | 能，随时 |
| 谁在用 | 路径、会话、`/api/agents/:name`、派发、工作流、A2A | 界面文字、Agent 对自己的称呼 |
| 是否可空 | 否 | 可（空 = 与身份名相同） |

一句话：**身份名是机器认的，显示名是人看的。**

## 规则

1. **创建即同名，但允许一次给定显示名**：`create` / `fork` 不带 `displayName` 时写
   `display_name = name`（默认，两个名字从第一天起不分叉）；调用方**显式给了** `displayName`
   就以它为准——用户常拿英文标识当身份名（`jianying-agent`）、中文当显示名（`剪映剪辑师`），
   创建接口一次写完才不会落到「建完再补一次改名」这条两步路（改名失败就静默退回身份名，
   而且那时会话已经开局、前端已经跳转，没人会回头补）。
   显式给的显示名不降级：不合规 400、撞命名空间 409；只有默认值（= 身份名）不合规时才静默
   不写该字段。
2. **名字全局唯一**：身份名与显示名共用一个命名空间。改名或新建时，候选名字不能等于任何
   Agent 的身份名或显示名（自己除外，大小写不敏感），冲突返回 409 并点名是哪个 Agent。
3. **显示名住在 Agent 资产里**：写 `manifest.yaml`，随 fork / 导出 / 换机一起走。平台侧
   `runtime/agent-ui.json` 里的旧值**既不读也不写**：启动时由 `migrateLegacyDisplayNames()` 搬进
   manifest（撞名或非法就丢弃并记警告），搬完删掉旧值。留着一个「界面上有、查重看不见」的名字
   就是同名卡的来源。
4. **改名只提交一个文件**：`setDisplayName` 只 commit `.agent/manifest.yaml`，不动 Agent 工作区
   里其它未提交改动（Agent 常常正在自进化）。
5. **`agent.md` 的 H1 只是文档标题**，不是名字：它不参与任何解析，界面也不读它。
6. **派发以身份名为准，显示名唯一命中时也认**：`agents.load()` 在目录名不存在时按显示名解析回身份名
   （命名空间保证唯一；脏数据里撞了多个就 404，绝不替人猜）。所以口头叫中文名、或老版本 `dispatch.mjs`
   拿显示名派发都不会再 404；`--list` 也会打印 `identity（显示名）`。
7. **显示名的边界**：1–32 个字符；先 NFKC 归一，再去掉零宽/双向覆盖等不可见字符，然后拒掉控制字符
   （含换行）与 `\p{Cf}`。它会原样进每轮的身份提示段与卡片：一个换行就能伪造成「- 事实：…」，
   一个零宽空格就能造出「看起来一模一样、其实两个码位」的重名。读侧（`manifestDisplayName`）
   也走同一套校验，手改坏的值不会被当成名字。
8. **清空要连根拔掉旧值**：改名或清空时，除了写 `manifest.yaml`，还删掉平台侧 `agent-ui.json` 里
   那份旧显名（键用**身份名**，请求里的名字可能是显示名别名）。清空的判断只看「字段在不在」：
   `display_name: 123` 这类脏值按旧条件会被当成「没设」直接早退，返回 200 却什么都没删。
9. **导入也走名字规则**：仓库名或显示名撞本机已有的 Agent 就 409 拒绝；身份被改名（`?name=` 或
   自动 `-2`）时显示名默认跟着新身份名走，否则「同一个包导两遍」会出现两张同名卡（本机没人用的
   自定义名会保留，并在 `warnings` 里说明）。
10. **查重与落盘在同一把锁里**（`names.ts` 的 `acquireNameLock()`）：并发两路改名/创建各自都能通过
    查重，不串行就会落地成两个同名 Agent。**所有「读整份 manifest → 写回」的路径都要进这把锁**
    （`setDescription` 也进）：两路并发时后写的那次用的是自己更早读到的 manifest，会把对方刚写的
    `display_name` 抹掉，并留下一个脏工作区（改名其实没落地，而没人会再回头看它）。
11. **内置可见名也占命名空间**：`meta-agent` 在界面上叫「元智能体」，但它的 manifest 里没有
    `display_name`。不把这类内置名算进查重，就能建一个真叫「元智能体」的 Agent——两张同名卡，
    而且 `dispatch 元智能体` 会派给新建的那个。见 `names.ts` 的 `BUILTIN_DISPLAY_NAMES`。

## 显示名怎么回退

引擎的 `Agent.displayName` **只装用户设的值，没设就是 `null`**；回退身份名是**显示层**的事
（`common/ui/src/catalog.ts` 的 `agentTitle()`），因为那一层还要照顾 `meta-agent → 元智能体` 这类
展示特例。引擎若提前把 `null` 填成身份名，那些兜底全成死代码——升级后平台上的中文名会一起退回
英文身份名。**平台侧旧值不再参与回退**：那会让「界面显示的名字」与「查重认的名字」变成两套。

## 实现位置

- `common/engine/agent/types.ts` — `AgentManifest.display_name`、`Agent.displayName`（没设就是 `null`）
- `common/engine/agent/names.ts` — 名字的全部规则：读/校验（`manifestDisplayName`、`normalizeDisplayName`）、
  唯一性（`assertNameAvailable`、`isNameFree`）、并发锁（`acquireNameLock`）
- `common/engine/agent/repository.ts` — `create`/`fork` 写入（`displayName` 可选，查重与上架在同一把锁里）、
  `setDisplayName()`（单文件提交 + 查重）
- `common/server/routes/agents.ts` — `POST /api/agents` 接收可选 `displayName`（非字符串 400）；
  `POST /api/agents/:name/fork` 同样可带
- `common/ui/src/views/home.tsx` — 「创建智能体」弹窗有「显示名（可选）」一栏，留空 = 与名称相同
- `common/engine/agent/legacy-names.ts` — 启动迁移：平台侧旧显示名 → manifest（幂等，撞名即丢弃并记日志）
- `common/engine/agent/transfer.ts` — 导入时的名字检查与显示名回退
- `common/server/routes/agent-ui.ts` — `POST /api/agent-ui/agents/:name`（改名入口）、`displayNameOf()`（只读 manifest）
- `common/engine/session/injection.ts` — 每轮身份段同时告知身份名与显示名
- `common/ui/src/catalog.ts` — `agentTitle(name, displayName)`；卡片、侧栏、页头、tab、弹窗统一走它
- `skills/dispatch-agent/scripts/dispatch.mjs` — `--list` 展示两个名字、用显示名派发时给提示
