# Proto-Agent 产品 Roadmap

> **半年产品战役：从 Agent 项目 → Windows + Web 产品 → 抢占第一批市场。**
>
> **核心差异化：自进化 Agent。**
>
> 不是“用了更好的模型”，而是**同一个 Agent 在持续工作中不断积累经验、发现问题、改进自己的能力，并把改进沉淀为下一次可复用的能力**。
>
> 核心目标不是做一个“更复杂的 Agent 平台”，而是让普通用户第一次使用就能把真实事情交给 Agent，并愿意持续把越来越多的事情交给它。
>
> **产品形态：Windows Desktop + WebUI。**
>
> **商业策略：初期免费，以产品体验和用户规模优先，先抢占市场，再逐步建立付费能力。**

---

# 1. 六个月目标

时间范围：**未来 6 个月**

半年结束时，希望产品完成从“技术项目”到“可公开使用的产品”的跃迁。

最终用户看到的不是：

    Runtime / Skill / Knowledge / Workflow / MCP / Agent Loop

而是：

    我的 Agent
        ↓
    告诉它目标
        ↓
    拖入文件 / 给它项目 / 给它任务
        ↓
    Agent 自己工作
        ↓
    实时看到过程
        ↓
    得到最终结果
        ↓
    它记住我
        ↓
    它越来越会做
        ↓
    它可以找其他 Agent 帮忙
        ↓
    它可以自己继续工作

半年产品目标（用户口径，不是能力清单）：

半年后，一个普通用户应该能这样用它：

    装好
      ↓
    建一个自己的 Agent
      ↓
    把一件真实的活儿交给它（带着文件）
      ↓
    看着它做
      ↓
    拿到能直接用的结果
      ↓
    下次它还认得我、还做得更好
      ↓
    它开始自己找活干

三种“半年后应该成立”的用户感受：

- **它真的能干一件完整的事**：不是聊天、不是片段。给目标 + 给文件，交出可直接使用的结果。
- **它真的越用越强**：同一个 Agent，第一周不会的，第三周会；用户能亲眼看到“它最近学会了什么、为什么改、改了什么”。
- **它真的像一个属于我的东西**：有名字、有样子、有脾气；记得我的偏好；能放后台、能定时、能找别的 Agent 帮忙。

北极星指标不是对话次数，而是：

> **用户愿意把多少真实工作交给 Agent。**

（用什么 Runtime、资产怎么存、怎么流式——都是实现细节，放在后面的阶段里，不占目标层。）

---

# 2. 产品战略

## 2.1 我们真正卖的是什么

不是：

> 一个 Agent Builder。

不是：

> 一个 ChatGPT 替代品。

也不是：

> 一套 Agent Framework。

而是：

> **一个会工作、会记住你、会从真实工作中持续自我进化，并且逐渐替你承担更多工作的个人 AI。**

真正的产品飞轮：

    使用越多
       ↓
    经验越多
       ↓
    能力缺口越清晰
       ↓
    自进化越频繁
       ↓
    Agent 越强
       ↓
    用户敢交付更多工作
       ↓
    获得更多真实经验

因此：

> **Self-Evolution 不是一个功能，而是整个产品的核心增长飞轮。**

---

# 3. 产品核心闭环

整个产品所有功能都围绕一个循环：

    用户目标
       ↓
    Agent 理解目标
       ↓
    Agent 执行
       ↓
    ┌───────────────┐
    │ 工具 / 文件    │
    │ 其他 Agent     │
    └───────┬───────┘
            ↓
         最终结果
            ↓
         用户反馈
            ↓
       Memory / Growth
            ↓
       Agent 变得更好
            ↓
       下一次继续工作

核心指标不是 Chat 次数，而是：

> **用户愿意把多少真实工作交给 Agent。**

---

# 4. 产品形态

半年内只聚焦两个主形态：

## Windows Desktop

主工作入口。

用户主要在 Windows 上：

- 创建 Agent
- 聊天
- 拖文件
- 操作本地文件
- 处理项目
- 运行本地工具
- 查看任务
- 查看 Agent 成长
- 使用本地 Runtime
- 调用云端 Agent / 云电脑

目标：

> **像一个安装在电脑里的 AI 同事。**

---

## WebUI

作为 Desktop 的补充，而不是另一套产品。

主要承担：

- 远程访问
- 云端 Agent
- Task / Job
- Session
- Agent 管理
- Memory / Growth
- Agent Team
- 设置
- 云端工作结果
- 多设备继续任务

目标：

> **电脑不在身边，也能继续使用自己的 Agent。**

---

## 暂不以 Mobile 为主战场

半年内不做完整 Mobile 产品。

移动端只考虑未来需要时的：

- 查看任务
- 接收通知
- 审批
- 快速聊天

避免在产品尚未验证前同时维护三套完整客户端。

---

# 5. 技术总架构

                         Windows Desktop
                                │
                             WebUI
                                │
                         ┌──────┴──────┐
                         │   API Layer │
                         └──────┬──────┘
                                │
              ┌─────────────────┼─────────────────┐
              ↓                 ↓                 ↓
           Agent             Session            Task
           Store             Manager           Engine
              │                 │                 │
              └─────────────────┼─────────────────┘
                                ↓
                         Runtime Adapter
                                │
              ┌─────────────────┼─────────────────┐
              ↓                 ↓                 ↓
             Pi                DSH            Claude Code
                                │
                                ↓
                        Agent Workspace
                                │
        ┌───────────────┬───────┼────────┬──────────────┐
        ↓               ↓       ↓        ↓              ↓
      agent.md        Skills  Knowledge Workflow      Memory

                                ↓
                          Tool / MCP / OS
                                │
                    ┌───────────┴───────────┐
                    ↓                       ↓
                 Local PC              Cloud Worker
                                            │
                                      Virtual Computer

基本原则继续保持：

> **Agent 决策，Runtime 执行，Platform 提供基础设施。**

平台不重新实现一个中央 Agent Loop。

平台也不主动把每个用户请求编译成：

    Task → Workflow → Skill → Action

Agent 自己决定什么时候需要：

- Skill
- Knowledge
- Workflow
- Tool
- Runtime
- 其他 Agent

平台负责把执行可靠地跑起来。

---

# 6. 现状盘点：已完成 vs 待办

> 截至 2026-09-20，按**仓库实际代码**盘点，不是按功能清单。
> 图例：✅ 已可用 · 🟡 部分 / 只有机制或约定，没有产品面 · ⬜ 未开始

## 平台骨架

- ✅ Agent = 一个 Workspace 目录（`agent.md` / `skills/` / `knowledge/` / `workflows/`），Git 记录版本；平台不做中央 Planner
- ✅ `AgentRepository`：list / load / create / fork / remove；meta-agent 不可创建删除；fork 从已提交 revision 导出
- ✅ 分层边界（`engine` / `server` / `ui` / `meta-agent` / `agents/`），用户 Agent 各自独立 git 仓库

## Runtime（已具备）

- ✅ 统一 `RuntimeAdapter`（create / resume / send / subscribe / abort / dispose / setModel / listModels）
- ✅ 统一事件（`message_delta` / `reasoning` / `tool_started` / `tool_completed` / `agent_completed` / `agent_error` / `run_cancelled`）
- ✅ 默认五个：`pi-sdk`（默认）、`opencode`、`dsh`、`claude`（官方 Agent SDK，真流式）、`codex`（Codex CLI，item 级流式；没装则显示不可用）
- 🟡 `pi`(CLI/RPC) / `claude-headless` 是 opt-in 的 process 回退，无真实流式
- 🟡 `resume` 是「按 transcript 重建」，不是真正的跨进程续跑
- ✅ 思考强度档位、权限预设透传、连接协议（openai / anthropic）

## WebUI（已具备）

- ✅ Home / Agent List、Create Agent、Agent Chat、Session List + 归档 / 删除
- ✅ 模型选择、Runtime 选择（会话级 + Agent 级）、权限、思考强度
- ✅ 附件：文件进出统一为 attachment（图片缩略图、其它类型卡片）；docx / pptx / xlsx / pdf 走 sidecar 文本提取
- ✅ 概览页可查看 技能 / 知识 / 工作流
- ✅ 定时任务：CRUD + 立即执行
- ✅ 工作流运行 + `type: human` 审批
- 🟡 Session Resume：能重新打开继续，但没有长任务 / 后台任务
- ✅ Agent Name；⬜ Agent Icon（自定义图标）

## Desktop（未开始）

- ⬜ 完全没有：仓库里没有 `desktop/`，也没有 electron / tauri

## Task / 长任务（未开始）

- ⬜ 没有 Task 实体（queued / running / waiting / paused / completed / failed / cancelled）
- ⬜ 没有后台运行 / 断点恢复 / 失败恢复 / 任务历史；「一次会话 = 一次执行」
- ✅ 有 cron 调度器（定时触发，每次建独立 Session）

## Experience / Evolution（只有机制与约定，无产品面）

- 🟡 机制有：设计文档 `13-自进化机制设计.md` + meta-agent 的 `self-improve` skill（V1-A：Analyze → Plan → Human Approve → Apply → Verify → Git Commit）
- 🟡 素材目录只是 **meta-agent 工作区里的约定**（`experience/`、`evolution/`、`tasks/`、`memory/`、`evaluation/`），平台不读取、不索引
- ⬜ 统一 Evolution Event 存储
- ⬜ 改进 Proposal 的产品面（diff / preview / approve / rollback 的 UI）
- ⬜ Experience / Trace Store；「任务结果 → Experience 提取」
- 🟡 Benchmark / Baseline：`meta-agent/evaluation/` 存在（`evaluations.md` + `_template/benchmark.yaml`）

## 数据布局

- 🟡 现状是 `agents/` + `runtime/`（sessions、`schedules.json`、`model-connections.json`）；Roadmap 要的 `data/{agents,sessions,tasks,memory,model-connections.json}` 还没对齐

## 协作 / 主动 / 云 / 账号（后期，见 §7.5）

- 🟡 Inherit：`fork` 已实现（创建时快照复制），之后终生独立
- ⬜ Merge、Multi-Agent（Agent-to-Agent）
- ⬜ Proactive：Event / Condition 触发（目前只有 Schedule）
- ⬜ Virtual Computer / Cloud Runtime / Cloud Worker
- ⬜ 账号 / 设备 / 数据隔离、Agent 权限、审计（当前**无鉴权、CORS 全开、只绑 127.0.0.1**）
- ⬜ Agent Sharing
- ⬜ 官网 / Landing Page / 安装包分发

---

# 7. 阶段计划：先验证，再扩张

## 7.1 前提：人力就是范围

这份计划唯一的硬约束是人力。以下按 **1–2 人全职** 估算（与实际不符，先改这一条）。

三条规则：

1. 人力不够时，**砍范围，不砍质量、不砍门禁**。
2. 每阶段结束必须有**可证伪的验收**；没过，下一阶段不启动。
3. **你自己不是每日用户之前，不做发布、不做客户端打包。**

阶段**按“价值被验证”排序，不按月份平均切**。原计划把桌面、云、协作硬摊进六个月，还把安全栈塞进发布月——这是它最主要的毛病。

---

## 7.2 P0 — 让 Agent 真正干活

**产品目标**：用户可以把一件真实的活儿（带着文件）交给 Agent，拿到结果，并且这次过程被记下来。

**用户能做什么**

- 拖入文件（PDF / Word / Excel / PPT / 图片 / 一堆文件）→ 说清要什么 → 看着它做 → 拿到结果（打开 / 下载 / 继续改）
- 会话可继续、可中断、可重开
- 最小记忆：「记住这个」「忘掉这个」「你还记得吗」——让“它记得我”在第一阶段就成立，而不是拖到第三阶段

**验收门禁**

- 你自己连续 ≥ 2 周、每天用它处理真实工作，不查文档
- 10 个真实任务里 ≥ 8 个结果可直接用
- 失败被记录下来，能说清“下次怎么避免”

**明确不做**：桌面打包、云、协作、主动工作、成长页面、账号。

---

## 7.3 P1 — 让用户看见它变强（核心差异化）

**产品目标**：用户第一次明确感到“它不是每次从零开始，它真的会变强”。

**用户能做什么**

- Agent 从一次真实任务里发现“我这次没做好” → 提出改进：为什么改、改什么、改完会怎样（**先给用户看，再落地**）
- 用户批准 / 拒绝 / 换个改法
- 改完能看出有没有变好，能回滚
- 一个「成长」页面：最近学会了什么、为什么、谁批准的、有没有变好

**自进化做多少，先说清（三级）**

- **建议**：Agent 发现问题 → 提出改进 → 用户批准才改。半年主线。
- **低风险自动**：明确、可回滚、改动小的（Skill / Knowledge），Agent 可自行提交，用户事后能看到。
- **持续优化**（长期后台自优化）：半年内不做。

**边界**（这是范围，不是技术）：自进化 = Agent 改自己的资产（agent.md / skills / knowledge / workflows）；平台只提供“记录 + 审阅 + 版本 + 回滚”。**不新增一个中央「进化引擎」。**

**验收门禁**

- 至少一个真实 Agent，30 天内完成 ≥ 3 次**经用户批准**的自我改进
- 其中 ≥ 1 次能用“同类任务一次做对”证明它真的变强
- 外部用户不看解释也能说出“它比上周强了”
- 任何一次坏改进都没有污染原 Agent（可回滚）

**明确不做**：全自动持续优化、Merge、云。

---

## 7.4 P2 — 把它做成普通人装得上、用得顺的产品

**产品目标**：一个陌生人装上就能用，不需要读文档。

**用户能做什么**

- 安装 → 建 Agent → 对话 → 拖文件 → 拿结果 → 接着做，全流程不迷路
- WebUI 作为远程 / 管理入口（电脑不在身边也能看和继续）

**验收门禁**

- 3 个非开发者，零指导下各自完成一次真实任务
- 每个卡点都能复现并修掉

**约束**：Windows 打包 / 自动更新 / 签名**必须在 Windows 或 CI 上验证**（当前开发机是 Linux）。所以这一步不要排在差异化被验证之前。

**明确不做**：账号体系、云、分享。

---

## 7.5 P3 — 拿到真实用户之后再排

这不是半年计划，是“有了用户和留存之后的路线”：

- **协作**：Agent 之间互相找活、共享能力
- **主动工作**：不只是定时，还有事件 / 条件触发
- **云电脑 / 云执行**：把长任务放到别处跑
- **账号 / 隔离 / 权限 / 审计 / 分享**

两个前置必须先在纸面上定清楚，否则一定返工：

1. **“能力怎么在 Agent 之间流动”** —— Merge 和分享都会用到：合并冲突怎么办、谁的资产说了算。现在没有定义。
2. **云电脑是持续成本**，不是一次性功能。免费拉新阶段**不做云电脑**；要做，它从第一天就是付费门槛。

**验收门禁**：留存和“愿意继续交付”的数据成立之后，才启动这一段。

---

# 8. 市场策略

## 第一阶段：产品猎人

目标不是马上做大众市场。

先抓：

### AI 重度用户

他们最容易感受到：

- Agent
- Memory
- Growth
- Runtime
- Multi-Agent

### 开发者

用于验证：

- Runtime
- Coding
- Tool use
- Desktop
- Cloud Computer

### 知识工作者

用于验证真正的：

> **Work Delegation**

包括：

- 程序员
- 独立开发者
- 产品经理
- 研究人员
- 写作者
- 内容创作者
- 独立创业者

---

# 9. 获客路线

## P0：Build in Public，但不是开源开发

产品不以开源为卖点。

内容重点：

> **展示 Agent 到底替用户做了什么。**

发布：

- 真实任务
- 前后对比
- Agent 工作过程

---

## P1：开始打“养 Agent”

内容：

> **我的 Agent 使用 30 天以后。**

重点：

- 记忆
- 性格
- 成长
- 自进化

用“它比上周强了”建立差异化产品心智。

---

## P2：装得上，才谈下载

产品化完成之后，才开始推“普通人也能用”：

- Windows 操作视频
- 安装与上手
- 一个真实用户的一天

---

## P3：团队、主动工作与正式 Launch

内容：

> **一个人拥有一整个 AI 团队。**
> **你下班以后，Agent 继续工作。**

展示：

- Research / Writer / Coding / Reviewer Agent
- 定时 / 事件触发
- 云执行（若那时已有付费门槛）

正式 Launch：

- 官网
- 产品视频
- Windows 下载 / Web 入口
- Demo / 用户案例 / 使用教程
- 免费计划（不含云电脑）

渠道测试：

- X / Reddit / Product Hunt / 中文 AI 社区
- 微信公众号 / 知乎 / 小红书 / Bilibili / 开发者社区

核心不是“渠道越多越好”，而是找到：

> **哪个渠道能够持续带来真正使用 Agent 的用户。**

---

# 10. 用户增长指标

半年期间不要只看：

    注册人数

核心指标建议：

## Activation

用户注册后：

> 是否创建第一个 Agent？

## First Work

> 是否把第一件真实工作交给 Agent？

## Completion

> Agent 是否真正完成任务？

## Retention

> 7 天 / 30 天后是否继续使用？

## Delegation

> 用户每周真正交给 Agent 的任务数量。

## Agent Growth

> Agent 使用一段时间后，是否形成新的 Memory / Skill / Workflow / Knowledge？

## Self-Evolution

> Agent 是否能从真实任务中发现问题、提出改进、完成修改，并在后续任务中证明改进有效？

## Team Usage

> 是否开始使用多个 Agent？

## Proactive Usage

> 是否开始让 Agent 在用户不在线时工作？

---

# 11. 半年最重要的产品指标

最终定义一个核心 North Star：

# Work Delegation

    用户真正交给 Agent 完成的工作

而不是：

    用户和 Agent 聊了多少句话

产品真正成功的信号是：

> **用户开始忘记自己以前是怎么做这件事的，因为现在直接交给 Agent。**

---

# 12. 里程碑

按阶段验收，不按月份平摊（见 §7）。

| 阶段 | 产品形态 | 用户得到什么 | 市场主线 |
|---|---|---|---|
| **P0** | 能干活 | 拖文件 → 交活 → 拿到结果；最小记忆 | 真实任务案例：“以前 2 小时，现在交给 Agent” |
| **P1** | 看得见变强 | 批准式自进化 + 成长页面 | “越用越强 / 养 Agent” |
| **P2** | 装得上 | 陌生人零指导可用（WebUI → Windows） | 下载 / 上手 Demo / 定位 |
| **P3** | 扩张 | 协作 / 主动工作 / 云（付费）/ 账号 | Team / 下班后继续 / 正式 Launch |

每个阶段**没过验收门禁，不进入下一阶段**。

---

# 13. 六个月后的产品形态

                         我的 Personal AI
                                │
               ┌────────────────┼────────────────┐
               ↓                ↓                ↓
          我的 Agent         Agent Team      Virtual Computer
               │                │                │
       ┌───────┼───────┐        │                │
       ↓       ↓       ↓        │                │
     Memory  Skills  Growth      │                │
               │                │                │
               └────────────────┼────────────────┘
                                ↓
                           真正执行工作
                                ↓
                       Windows + Cloud + Web
                                ↓
                         随时继续 / 自主工作

最终用户拥有的不是一堆聊天机器人，而是一组真正属于自己的、会持续进化的 Agent：

- 能工作
- 能使用文件和工具
- 能记住用户
- 有自己的性格和身份
- **从真实工作中持续自我进化**
- 持续成长
- 可以继承能力
- 可以合并能力
- 可以相互协作
- 可以在云端电脑中工作
- 可以跨 Desktop / Web 使用

最终体验：

> **我有一群会成长、会协作、真正能替我工作的 AI。**

---

# 14. 不做什么

半年内明确克制：

### 不做

- 大型 Agent Builder
- 复杂 Workflow 可视化编排器
- 中央 Multi-Agent Planner
- 一开始就建设重型企业权限系统
- 完整 Mobile Client
- 过早 Marketplace
- 为了技术完整性而做大量 SDK
- 为了“平台化”而增加抽象层
- 一个中央「进化引擎」/ 平台级自进化运行时（自进化是 Agent 改自己的资产，平台只提供记录 / 审阅 / 版本 / 回滚）
- 为了对齐一张目录图而重构 `agents/` 与 `runtime/`（资产要被 Git 管理，会话 / 记忆不该进版本）
- 免费拉新阶段做云电脑（每用户一台云电脑是持续成本）

### 要做

> **把用户真正想交给 Agent 的工作做好。**

---

# 15. 最终产品愿景

                    User
                     │
                     ↓
              ┌──────────────┐
              │  My Agents   │
              └──────┬───────┘
                     │
        ┌────────────┼────────────┐
        ↓            ↓            ↓
      工作 Agent   研究 Agent   创作 Agent
        │            │            │
        └────────────┼────────────┘
                     ↓
                Agent Team
                     ↓
              Persistent Agent
                     ↓
              Virtual Computer
                     ↓
             Cloud / Internet
                     ↓
                 Real Work

最终不是：

> **“我有很多 AI。”**

而是：

> **“我有一群属于我的 AI，它们会工作、会记住我、会成长、会协作，而且可以一直替我工作。”**

---

# 16. 核心战略结论

半年只做一件大事：

> **把“Agent”从一个技术概念，变成普通用户每天真的会依赖的产品。**

技术负责让它：

**能做。**

产品负责让它：

**好用。**

Self-Evolution 负责让它：

**越用越强。**

Memory 负责让它：

**越来越懂用户。**

Multi-Agent 负责让它：

**越来越强。**

Cloud Computer 负责让它：

**真正拥有行动能力。**

营销负责让市场：

**知道它、试用它、留下来。**

商业化则放在：

**用户规模和使用习惯形成之后。**

真正需要抢占的不是一次安装，而是：

> **让用户尽早形成“这件事情以后直接交给我的 Agent”的习惯。**

因为一旦 Agent 持续积累 Memory、Experience 和自进化能力，迁移成本和长期价值都会自然提高。

这半年不是终点。

它应该完成的是：

    项目
      ↓
    产品
      ↓
    用户
      ↓
    习惯
      ↓
    市场
      ↓
    Personal AI
