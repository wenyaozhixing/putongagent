---
name: skill-ops
version: 2.0.0
category: meta
description: 建、改、验、退役 Skill 的唯一流程：先判定该不该建，再按 _spec 十维写，写完用真实任务复测、留改前改后对比，最后版本化或退役。当用户说「把这个做法存成技能」「这个技能不好使」「技能重复了要不要合」「过一遍技能」时用本技能。
inputs:
  - 要沉淀的做法 / 要修的问题（来自真实任务，不是想象）
  - 目标 Agent 工作区（缺省 = 自己）
outputs:
  - 一份 SKILL.md（含 frontmatter），或一次明确的「不该建技能」判定
  - 复测证据：同一目标改前 / 改后的表现对比
dependencies:
  - skills/_spec/SKILL_SPEC.md（十维标准）、_spec/QUALITY_CHECKLIST.md、_spec/SKILL_TEMPLATE.md
  - 单技能复测：POST /api/agents/<name>/skills/<skill>/run  {"goal":"..."}
next_skills:
  - self-audit
  - self-improve
  - workflow-ops
---

# Skill Ops（技能的建 / 改 / 验 / 退）

## 1. 三个必须先知道的事实

1. **技能 = 一个目录 + 一个 `SKILL.md`**，目录名就是技能名；`skills/_spec/` 没有 SKILL.md，不是技能。
2. **frontmatter 只认 `name` / `description` / `version` / `category`**。缺 `description` 的技能在能力清单里是一条没有说明的条目，等于隐身。
3. **正文就是喂给模型的提示词**：单技能运行只做「`Skill: <名>` + 正文 + `Goal:`」的拼接。所以写得抽象 = 没写；写进去的命令、判据、反例，就是模型唯一的依据。

## 2. 该不该建（先过这一关，别跳过）

```text
同一类任务做过 3 次以上，且每次都要重新想步骤   → 建
只是这次的特殊情况，别处用不上                 → 不建（写进 knowledge 或经验就够）
已经有技能覆盖，只是名字不像                     → 改那个技能，不新建（重复入口比缺入口更贵）
一次就能做完、没有稳定方法                       → 不建
```

**判据**：新建技能必须能说出「下次什么情况下该用它」，说不出就不建。

## 3. 写（按 _spec 十维，至少 8 维）

`skills/_spec/SKILL_SPEC.md` 要求的十维：Scope / Input / Reasoning / Process / Decision / Rules / Examples / Output / Evaluation / Collaboration。
落到文件里的最小骨架：

```markdown
---
name: <目录名一致>
version: 1.0.0
category: <ops|meta|domain|...>
description: <一句话说清干什么 + 什么时候触发；要能被别人看懂才选得对>
inputs: [...]        # 必需 / 可选 / 从哪来
outputs: [...]       # 稳定结构，不是「一份报告」这种含糊话
dependencies: [...]  # 命令、路径、前置资产
next_skills: [...]   # 干完之后通常接哪个技能
---

## 是什么 / 不是什么      ← Scope：负责与不负责必须各写一条
## 步骤                  ← Process：能照着做，每步带命令或判据
## 判断                  ← Decision：IF → THEN → ELSE，写真实分支
## 硬约束                ← Rules：不可越界的几条
## 验收                  ← Evaluation：怎么算做到了（可复跑）
## 坑 / 反例              ← Examples：踩过的具体例子
```

**判据**：把「步骤」给别人照做能复现，把「验收」给自己能判对错。做不到这两条，就是还没写完。

## 4. 验（没验过就不算沉淀）

```sh
# 单技能跑一次：拿一个真实目标，看它是否真能产出可用结果
curl -s -X POST "${PROTO_AGENT_API_BASE}/api/agents/<name>/skills/<skill>/run" \
  -H 'content-type: application/json' -d '{"goal":"<真实目标>"}' | head -40
```

- **改前先跑一次记下结果，改后再跑同一个目标**——没有改前记录就不是改进，只是改动。
- 结果退化 → 回滚到改前版本（git 里那份），别在退化版本上继续加东西。
- 技能能不能被选中，取决于 `description` 的触发词：写完用自己的说法试一次「用户会怎么说」，对不上就改 description。

## 5. 版本与退役

- 只想补例子 / 修错别字 → 升 patch（1.0.0 → 1.0.1）。
- 加步骤、改判据、改输出了 → 升 minor，并在文中写清「和旧版差在哪」。
- 退役前先确认没人引用：

```sh
grep -rn "<技能名>" agent.md workflows/ knowledge/ skills/ | grep -v "skills/<技能名>/"
```

  有引用就先改引用，再删目录；`git rm -r` 而不是留空目录。

## 6. 与 workflow 的边界

- 技能是**方法**（可被任一步调用），workflow 是**流程**（动作 + 判定 + 路由）。
- 一个技能需要「多步 + 判定 + 回退」时，别把流程塞进 SKILL.md——写 workflow，技能只留一部。
- 反过来，workflow 里每步 `skill:` 的值必须是真实存在的技能名（加载期就校验）。

## 7. 验收清单（交付前逐条打勾）

- [ ] 目录名 = frontmatter `name`
- [ ] `description` 说清了「干什么 + 什么时候用」
- [ ] 有「不负责」一条
- [ ] 步骤里有可复制的命令或明确判据
- [ ] 有验收方式，且能复跑
- [ ] 有至少一条真实反例 / 坑
- [ ] 改过的：留有改前 / 改后同目标对比
