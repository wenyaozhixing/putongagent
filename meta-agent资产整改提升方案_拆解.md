# meta-agent 资产整改提升方案 拆解列表

> 依据：`meta-agent-redundancy-review-v2.md`（审的是**用户机器上的 live 副本**）。
> 本拆解已把评审结论**逐条对照仓库模板 `meta-agent/` 复核**：除「缺 `runtime-ops`」「品牌漂移（Meta-Agent vs 元智能体）」属 live 副本独有外，**其余问题在模板里同样成立**，会随发布与 fork 继续传下去。
> 拆解只产出列表，不负责执行。
>
> **对评审的一处推翻：`llm-wiki-ops` 不退役。** 评审用"全库零引用"判它孤儿，但 Skill 的发现渠道是平台**每轮注入**的能力清单（`injection.ts:44-56`，一行 `- \`name\` — description`），不是文件互引 —— "零引用"对 Skill 不成立（对静态知识页才成立）。`llm-wiki-ops` 正是注入清单里**唯一**覆盖"知识库日常运维"的入口；且 `self-learn` 讲的是学习管线（缺口→验证→沉淀），不覆盖查询/入库分诊/索引日志维护/冲突处理。它与 `knowledge/README.md` 重复是**该做成单一来源**的理由，不是删除的理由。判据改为：Skill 退役只认"职责被另一个 **Skill** 真覆盖"（E3），不认"零引用"。 按新判据复核另外两个被判孤儿的：`replan` **仍退役**（`diagnose` 有 `re_plan` 决策（:5,:54,:82）、`repair:27,31` 明确退回 `re_plan`，被 Skill 真接了；且它无 frontmatter，注入清单里只有光秃秃一行 `replan`）；`skill-ops` **仍退役**（`self-improve` 覆盖四类资产的创建/修改/验证/回滚/退役 + `_spec/VERSIONING.md` 管版本 ——三个里最勉强，但覆盖成立）。 **再推翻一处：`self-audit` 也不退役。** 评审自己承认它 E3 不成立（“责任域无其他承担者”），只因“零引用”就把它打成待决策；但它 frontmatter 完整（注入清单里是正经入口），职责独一份（`self-improve` 是被动触发、`detect_observation` 只看运行数据，**主动巡检资产**无人承担）——保留，无需人类决策。

## 0. 目标

逐项关闭评审 v2 列出的 meta-agent 资产问题（模板 + live 副本），让发行版里 `agent.md` 的执行入口真的可用，并补上能拦住复发的确定性检查。

**完成判据**（三条全满足才算完成）：

1. 评审 v2 每条问题都有可核对的**终态**：退役 / 已修 / 已标注 / 人类决策留档；且模板 `meta-agent/` 与 live 副本都到位。
2. 安装态按改后的 `agent.md` **原样执行**能跑通一条 Workflow（`run` 退出码 0 / `status=passed`）。
3. 平台里存在 **5 个真的确定性检查**（`agent-workspace-valid` / `workflow-valid` / `skill-frontmatter` / `skill-version-semver` / `capability-map-consistency`）——现状它们只出现在 `evaluation/README.md`，`common/` 里零实现。

## 1. 边界（谁改什么 —— 决定每条落在哪）

| 范围 | 归属 | 谁能改 |
|---|---|---|
| 仓库模板 `meta-agent/` | 平台代码（平台仓库 track） | 平台侧直接改 |
| live 副本 `<数据目录>/agents/meta-agent/` | Agent 自身资产（自带 git） | **只能** meta-agent 走 `self-improve` + 人类逐 Plan 批准 |
| `scripts/`、`memory/`、`.agent/` | 不在自进化允许范围内 | **只能**人类 / 平台改 |
| `common/` 平台机制 | 平台代码 | 平台侧改 |

## 2. 拆解树

- **L0** meta-agent 资产整改提升
  - **L1.1** 模板整改（仓库 `meta-agent/`，平台可直接改）
    - **L2.1.1** Skill 层整改
      - **L3.1.1.1** 退役 `skills/replan/`（职责已由 `diagnose` 的 `re_plan` 决策 + `plan` + `repair` 承担）— 物料：无 — 验证：`ls meta-agent/skills/replan` 不存在；`grep -rn "skills/replan" meta-agent --exclude-dir=.git` 无命中（注意别误伤 `re_plan` 决策字）
      - **L3.1.1.2** 退役 `skills/skill-ops/` 并改 `skills/project-ops/SKILL.md:38`（"见 skill-ops"）— 物料：无 — 验证：目录不存在；`grep -rn "skill-ops" meta-agent --exclude-dir=.git` 无命中
      - **L3.1.1.3** **保留** `skills/llm-wiki-ops/` 并把它做成知识库运维的**单一来源**：补全「入库分诊」「索引/日志维护」「冲突保留证据与状态」；`knowledge/README.md` 的「操作规范」段收敛为**指向它**（消除重复，避免两份漂移）— 物料：无 — 验证：`knowledge/README.md` 操作规范不再与 SKILL 内容重复（只剩结构 + 指针）；`llm-wiki-ops/SKILL.md` 含分诊/索引日志/冲突三类操作；`grep -rn "查询.*wiki\|入库" meta-agent/knowledge/README.md` 不再出现规则正文
      - **L3.1.1.4** 按 `_spec/SKILL_SPEC.md` 重写 `skills/detect_observation/SKILL.md`（补 `name`/`version`/`category`/`description` frontmatter + 规范结构，现为旧 `INPUT/ROLE/OBJECTIVE` 提示词式）— 物料：`skills/_spec/SKILL_SPEC.md`、`SKILL_TEMPLATE.md` — 验证：frontmatter 可解析且 `name` = 目录名；结构对照十维标准不缺项
      - **L3.1.1.5** 把 `skills/search/SKILL.md` 的「电商/浏览器抓取路线」整节移入 `knowledge/`（通用搜索 Skill 只留通用流程）— 物料：无 — 验证：`search/SKILL.md` 无 `淘宝|1688|opencli-humanize|x5sec|AUTH_REQUIRED`；`knowledge/` 下新增该文档并登记
      - **L3.1.1.6** 修 ops 类 Skill 的端口与脚本路径（`project-ops`/`project-troubleshoot`/`schedule-ops`/`runtime-ops`；全库 8 处 `8091`、5 处 `scripts/server.sh`）：端口统一改读数据目录 `runtime/listen.json`，启停改用平台现有入口 — 物料：发行版实测端口来源（`runtime/listen.json`）— 验证：`grep -rn "8091\|scripts/server.sh" meta-agent/skills` 剩 0（仅允许出现在"默认值/历史"注解里）
      - **L3.1.1.7** 修 `skills/workflow-ops/SKILL.md` 重复的「## 6」（148 行「验收」/ 156 行「最小示例」）— 物料：无 — 验证：`grep -c "^## 6" skills/workflow-ops/SKILL.md` = 1，编号连续
    - **L2.1.2** Workflow 层整改
      - **L3.1.2.1** `agent.md:41-47` 的 Workflow 清单补齐 `evolve-agent`（现状登记 7 条 vs 目录 8 条）— 物料：无 — 验证：清单条数 = `ls -d meta-agent/workflows/*/ | wc -l` = 8
      - **L3.1.2.2** 同步 `skills/plan/SKILL.md:54` 的示例（现写 `workflow: evolve-agent`）到 L1.3 决策后的目标 — 物料：L2.3.1 决策 — 验证：`grep -n "workflow:" skills/plan/SKILL.md` 指向实际存在的 workflow
    - **L2.1.3** agent.md 发行版执行入口（评审 §13，产品级 bug）
      - **L3.1.3.1** 改「执行入口」段：CLI 用**安装目录**定位（`<安装目录>/resources/dist/common/server/cli/workflow.js`），不再向上找 `package.json`（发行态向上无 package.json → `ROOT=/` → CLI 不存在）— 物料：发行版安装目录、CLI 实测位置 — 验证：安装态按新写法跑 `… workflow.js --help` 退出码 0
      - **L3.1.3.2** 端口获取改读数据目录 `runtime/listen.json`，不再依赖 `API_PORT`/默认 `8091`（发行态两者都没设，实际端口写在 listen.json）— 物料：`runtime/listen.json` — 验证：安装态 `curl http://127.0.0.1:<listen.json 端口>/api/runtime` → 200；`http://localhost:8091/api/runtime` → 不可达
      - **L3.1.3.3** 去掉 `agent.md:61` 的 `scripts/server.sh` 引用（工作区没有 `scripts/`）— 物料：无 — 验证：`grep -n "scripts/" meta-agent/agent.md` 无命中
    - **L2.1.4** Knowledge 层整改
      - **L3.1.4.1** 把 `knowledge/evaluations.md` 并入 `evaluation/evaluations.md` 后退役（双份台账必漂移）— 物料：无 — 验证：`knowledge/` 下不再有 `evaluations.md`；`knowledge/README.md:13` 的"评估记录保存在 `evaluation/`"成立
      - **L3.1.4.2** 修 `knowledge/wiki/wiki_index.md` 两条失效链（`entities/pi-coding-agent-runtime.md`、`topics/pi-integration-analysis.md` 均不存在）+ `wiki/log.md:11-14` 两条"有 log 无页"记录 — 物料：无 — 验证：`wiki_index.md` 里每个链接 `test -f` 命中；log 每条都有对应页或显式标退役
      - **L3.1.4.3** 修相对/旧布局路径：`knowledge/raw/README.md:10`（`wiki/wiki_index.md`）、`skills/evaluate/SKILL.md:37`（`meta-agent/evaluation/`）— 物料：无 — 验证：按各自所在目录解析都能命中
      - **L3.1.4.4** 收敛 `knowledge/wiki/platform/development-workflow.md`（116 行**平台开发者**文档，越界且与 `CLAUDE.md`/`docs/` 重合）→ 退役或改成只读"定位表" — 物料：无 — 验证：文件不含 `npm run build|vitest|新增 Runtime Provider` 等内容（或文件不存在）
      - **L3.1.4.5** 对齐 `wiki/platform/platform-architecture.md`、`troubleshooting.md` 的旧布局表述（live 在 `agents/meta-agent`、模板在安装目录、`agents/` 被 gitignore）— 物料：无 — 验证：`grep -rn "仓库根\|agents/meta-agent" meta-agent/knowledge/wiki/platform` 与现状一致
    - **L2.1.5** 非自进化区（`scripts/`、`memory/`；超出 meta-agent 自进化范围 → 人类/平台改）
      - **L3.1.5.1** 退役或显式标 deprecated `scripts/runtime.py`、`workflow-steps.py`、`env.sh`、`run-agent.sh`（`claude -p … --dangerously-skip-permissions` 的执行入口双轨，绕过 Gate，正是本库 EXP-001 所述风险）— 物料：无 — 验证：`grep -rn "dangerously-skip-permissions" meta-agent` 无命中（或文件已删）
      - **L3.1.5.2** 修 `memory/environment.md` 的 `cli: claude`（现实是 `.agent/runtime.yaml` 的 `provider: dsh`）— 物料：`.agent/runtime.yaml` — 验证：该字段与实际 provider 一致
  - **L1.2** 平台机制整改（`common/`）
    - **L2.2.1** 给 live 副本一条"拿到模板更新"的路径（现状：迁移 commit `adopt legacy meta-agent` 不在 `PLATFORM_META_AGENT_COMMITS` 白名单 → 平台判定"被改过" → **永不自动同步**，`runtime-ops` 就是这样丢的）— 物料：`common/server/data-home.ts`、UI `common/ui`、L2.3.2 决策 — 验证：装旧版 → 升级 → live 收到修复或 UI 出现"模板已更新"提示；`common/tests` 有对应单测
    - **L2.2.2** 把 5 个确定性检查实现成真（`skill-frontmatter` 等，现全库只在 `evaluation/README.md` 出现）— 物料：`docs/详细设计/13-自进化机制设计.md`、`evaluation/README.md` 规范 — 验证：拿"含孤儿 + 缺 frontmatter"的资产跑 → 报红；拿干净资产跑 → 绿
    - **L2.2.3** 给 Agent 会话注入 `API_BASE_URL`（= L3.1.3.2 的平台侧修法，二选一或都做）— 物料：`common/engine/session/injection.ts` 或 adapter env、L2.3.3 决策 — 验证：会话内 `echo $API_BASE_URL` 有值且指向 listen.json 端口
  - **L1.3** 人类决策（**先定**，L1.2 / L3.1.2.2 依赖它）
    - **L2.3.1** evolve 系列收敛方向：退役 `evolve-agent`（示例改用 `evolve-from-requirement`），还是把 4 条 `evolve-from-*` 合并为 1 条参数化、保留 `evolve-agent` 作唯一主链 — 物料：人类决定 — 验证：`diff` 显示剩余 workflow 不再近同构；`agent.md` 清单与 `plan:54` 同步
    - **L2.3.2** 模板与 live 的关系：是否以发行版模板为权威源、是否接受"平台可直接改模板资产" — 物料：产品策略 — 验证：结论据以确定 L2.2.1 的方向
    - **L2.3.3** 执行入口修法：只改 `agent.md` 文档 / 平台注入 `API_BASE_URL` / 两者都做 — 物料：人类决定 — 验证：结论据以确定 L2.2.3 是否执行
  - **L1.4** 落地与验收
    - **L2.4.1** live 副本整改：由 meta-agent 走 `self-improve`（人类逐 Plan 批准）应用与模板同款修复 — 物料：人类批准 + 干净工作区（`git status --porcelain` 空）— 验证：live `git log` 有对应 commit；复跑评审 §2 引用面检索 → 孤儿数 0
    - **L2.4.2** 下游 fork 传播（`desktop-qa` 等已复制 4 孤儿、缺 `runtime-ops`）— 物料：各 Agent 自身走 `self-improve` — 验证：`desktop-qa/skills/` 无孤儿且含 `runtime-ops`
    - **L2.4.3** 端到端验收：在装了新包的机器上按改后的 `agent.md` 真跑一条 Workflow 到 `passed` — 物料：Windows 验证机（VM）+ 平台服务在跑 — 验证：`run` 退出码 0 / `status=passed`；UI 能看到同一 Session

## 3. 建议执行顺序

1. **先定 L1.3 三个决策**（不先定，L1.2 与 L3.1.2.2 会返工）。
2. 再做 **L1.1（模板）** —— 平台可直接改，改完即可随下次发布出去。
3. 并行做 **L1.2（平台机制）** —— 其中 L2.2.2（检查成真）决定"以后还会不会再长出孤儿"。
4. **L1.4.1/2** 走 meta-agent `self-improve`（⚠️ 只能带人工批准的 Plan；`scripts/`、`memory/` 两条按边界只能人类/平台改，不能塞进 meta-agent 的 self-improve）。
5. 最后 **L1.4.3 端到端验收**（评审自己 §9 声明未做的那一步）。
