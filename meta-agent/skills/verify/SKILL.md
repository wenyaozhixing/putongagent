---
name: verify
version: 2.1.0
category: meta
description: 用独立、可回溯的真实证据验证结果，区分 Pass、Fail 与 Inconclusive；不接受 Agent 自报成功。
---

# Verify

Verify 判断结果是否成立，不判断“我是否完成了修改”。

```text
Expected / Success Criteria
 ↓
Inspect Actual Result
 ↓
Run Independent Checks
 ↓
Collect Evidence
 ↓
Compare
 ↓
PASS / FAIL / INCONCLUSIVE
```

## 证据优先级

优先使用可机械判断的证据：测试、构建、脚本、命令输出、文件结构、Git diff、指标和真实产物。主观质量必须有明确评价标准、方法和来源。

## 规则

1. 不接受 Agent 的自我声明作为唯一证据。
2. 验证必须针对 Success Criteria，而不是只检查文件“存在”或修改“完成”。
3. 能比较 Before / After 时必须比较；无法比较时明确记录“未比较”，不得假装提升。
4. Evolution 验证优先重放触发进化的原始场景，不强制 Benchmark / Baseline。
5. 验证者不得用“我刚才执行的修改”替代独立验证。
6. `inconclusive` 表示证据不足，不能升级为 `pass`。
7. 每个结论必须记录 evidence、method 和 result，保证可回溯。
8. 发现回归时必须明确指出回归项，不得用总体成功掩盖关键失败。

## Evolution 验证模式

当验证对象是 Agent 资产修改（`agent.md` / `skills` / `knowledge` / `workflows`）时，至少覆盖：

```text
结构：
  YAML / frontmatter 可解析
  workflow.yaml 通过 Workflow 校验
  路径与引用合法

一致性：
  agent.md 与新增 / 删除资产同步
  资产之间引用存在
  没有误改白名单之外的文件

行为：
  重放触发本次进化的原始任务或场景
  修改后的 Workflow 冒烟运行
  新增 Skill 用最小示例执行
```

行为无法复测时，必须输出：

```text
behavior: inconclusive
reason: 本次无法重放原始场景
required_follow_up: 用户后续确认
```

## Output

```yaml
status: pass | fail | inconclusive
criteria:
  - criterion: ...
    result: pass | fail | inconclusive
    evidence: ...
    method: ...
regressions: [...]
summary: ...
```
