---
name: smart-locate
version: 1.0.0
category: capability
description: 找文件/模板/模型/配置/日志时的标准搜索顺序——先看已知根目录，再限目录查找，最后才允许带刹车的全盘扫描。避免裸 find / 卡在外部盘上。
---

# Smart Locate

用于任何「这个文件在哪」的问题：工作流模板、模型权重、配置、日志、脚本。

## 硬规则

不要一上手就 `find /`。全盘扫描在挂了大容量盘（`/media`、`/mnt`、网络盘）的机器上会跑几分钟到几十分钟，进程进入 `D` 状态（不可中断 IO），界面上表现为「已卡住」，实际是在空转烧磁盘。

## 四步顺序（必须按序，前一步失败才走下一步）

1. **猜根目录，直接 ls**：先用手上已知的项目根/数据根。

   ```bash
   ls <root>; ls <root>/models; ls <root>/user/default/workflows
   ```

   大多数情况到这一步就找到了。

2. **限目录递归**：关键词取最短的唯一片段（`*minimax*` 而不是 `*minimax_h3_video_vae_fp16*`）。

   ```bash
   find <已知根> -maxdepth 4 -name "*关键词*" 2>/dev/null | head -20
   ```

3. **索引 / 快速工具**：`locate <关键词>`（有就用，比 find 快几个数量级）、`fd <关键词>`、`rg --files | rg <关键词>`。

4. **兜底全盘，必须带刹车**：

   ```bash
   timeout 60 find / -maxdepth 6 \
     \( -path /proc -o -path /sys -o -path /dev -o -path /media -o -path /mnt \) -prune -o \
     -name "*关键词*" -print 2>/dev/null | head -20
   ```

   超时就停：不要重跑同一条，改为缩小关键词或调整 `-maxdepth`。

## 反例（出现即视为失败信号，立刻停手换方法）

- 裸 `find /`：无 `-maxdepth`、无 `timeout`
- `grep -r /`、`rg 关键词 /`：全盘文本搜索
- `du -sh /`、`tar` / `rsync` 全盘遍历
- 同一条搜索命令重跑第三次

## 卡住时的判断

命令超过 60s 无输出、进程状态 `D`，几乎一定是外部盘/网络盘遍历。不要等，终止后从第 1 步重来。

## 找到之后

把「实际路径」写回任务上下文或对应 skill/knowledge，下次同类任务直接从第 1 步的根目录开始，不再重复搜索。
