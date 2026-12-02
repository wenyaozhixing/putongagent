# ComfyUI 端到端案例

## 1. 目标

用户对 Proto-Agent 提出：

> “用 ComfyUI 画各种风格的画，比如写实、动漫、水彩。”

目标是验证 Proto-Agent 能否通过**修改自己的资产**自主形成可执行的领域 Agent。

## 2. Create

```text
Proto-Agent
 ↓ FORK
Seed Agent
 ↓
目标 = ComfyUI 多风格绘画
```

Proto-Agent 本身不被修改。

## 3. Plan

```text
Objective 1：ComfyUI 基础能力
├── Step：学习基础知识
└── Step：创建操作 Skill

Objective 2：基础生成能力
├── Step：创建文生图 Workflow
└── Step：验证生成

Objective 3：多风格能力
├── Step：写实
├── Step：动漫
└── Step：水彩
```

## 4. Knowledge / Skill / Workflow

通过 Search 获取 ComfyUI Architecture、Workflow、API、Nodes、Models、LoRA 等知识；创建 `comfyui_operator` 和 `stylized_drawing` Skill，并建立基础及风格 Workflow。

## 5. Execute

```text
Task
 ↓
Workflow
 ↓
Skill / Runtime
 ↓
Image Output
 ↓
Gate
```

## 6. 自改进

例如 Anime 质量不够：

```text
发现动漫风格输出质量不足
 ↓
Agent 修改自己的资产：
 ├── 修改 anime Workflow 的 Prompt
 ├── 调整模型与 LoRA 选择
 └── 更新 Knowledge 记录有效组合
 ↓
验证输出质量
 ↓
Git Commit（不满意可回滚）
```

## 7. 核心机制

```text
Goal
 ↓
Plan
 ↓
使用 / 创建 Skill、Knowledge、Workflow
 ↓
执行
 ↓
发现不足 → 修改资产 → 验证 → Git Commit
 ↓
继续 / 调整
```

这个案例验证 File-first Agent 如何通过修改自己的四样核心资产，从通用 Agent 逐步形成领域能力。
