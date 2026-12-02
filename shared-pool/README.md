# 共享池（shared-pool）

全平台共用的一份能力资产：`skills/`、`knowledge/`、`workflows/`、`scripts/`，以及**平台基因** `gene.md`。

身份（`agent.md`）与记忆（`memory/`）**不在这里**——它们永远是每个 Agent 自己的。
基因反过来：核心 `gene.md` 就在池根，全平台唯一一份（每轮注入，见 `common/engine/session/injection.ts`），
每个 Agent 只留自己的领域落地层 `gene.local.md`。

## 它怎么流动

1. 它就是这份目录：跟平台代码一起提交、一起评审、一起发布；
2. 打包时随发行包带上（`common/scripts/release.mjs` 的 `COPY`）；
3. 安装时（数据根还没有池）整份拷到 `<数据根>/shared-pool/`；已经有的机器**不动**；
4. 之后平台升级带来新版池，由**元智能体**判断要不要升：`agents.js pool upgrade`（先 `--dry-run` 看差异）；
5. 引用型 Agent 解析能力时**本地同名优先、其余落这里**。

升级按 `shared-pool.yaml` 的 `version` 判断：本机是 v32，安装包里更高就显示「可升级」并由元智能体执行
`pool upgrade`；真正的合并按文件三方比较：本机没改过的用新版覆盖，改过的留着不动、列进报告等元智能体
merge（旧池整份备份在 `<数据根>/runtime/pool-backups/`）。

运行时不扫描、不发布、不迁移：没有第二份真源，改一条共享能力就是改这里的文件并提交。

## 每个 Agent 怎么用它

- 直接用：什么都不用做，本地没有的自动落到这里；
- 要改某一条：把它复制到自己的 `skills/<name>/` 再改（本地同名即覆盖），从此那条由它自己负责；
- 想跟上池里的新版：删掉自己那份本地副本（`agents.js pool follow <agent> <name>`）。

## 往里加东西有什么规矩

- 平台基因 `gene.md` 在池根，**每轮注入到所有 Agent**：改一个字全平台立刻读到，改它要人批准，并跑 `npm test`（`gene.test.ts` 守住预算与条款完整性）。
- 加了就跑得通的、任何 Agent 都用得上的才加：平台通用机制（自进化、检索、写资产的方法、平台通用操作）。
- 某个 Agent 的领域资产（厂商适配、某个产品的方法论）不要加：它会进每个 Agent 的注入清单，而多数 Agent 永远用不到。
- 改完把 `shared-pool.yaml` 的 `version` +1，否则已装的机器不会升级（忘了也不会漏出去：三个打包
  入口会在打包前自动 +1，见下面一条）。
- **`version` 的判据是「内容有没有变」，不是「有没有加东西」**：改一个字、删一个技能、改一行 `gene.md`
  都算变，都要 +1；只有真的没动任何文件才不用动它。漏了的后果是静默的——那台机器徽标不亮、没人
  执行 merge、新内容永远到不了，也不报错（2026-11-20 核：最近 28 次动池的提交里有 8 次漏，全是
  「改」和「删」）。
- 现在忘了也不会漏出去：三个打包入口（`common/scripts/release.mjs`、`package.mjs`、
  `common/desktop/lite/build.mjs`）打包前都会跑 `ensurePoolVersionBumped()`——池内容变了而版本号没变，
  就**自动把 `version` +1**，并把「改了哪几处」讲给打包的人看，打包照常继续。
  不必手算号；但如果在 HEAD 同步之后才改：版本号这一行得跟着提交（`git archive HEAD` 只取已提交内容）。
- 改完在 PR 里说明会影响谁——它是所有引用型 Agent 的执行底座，坏一次全体受影响。
