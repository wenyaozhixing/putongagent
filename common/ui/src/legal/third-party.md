---
title: 第三方开源许可（NOTICE）
updated: 2026-12-02
---

PutongAgent 为**开源软件**（PolyForm Noncommercial 1.0.0），且包含并使用多个第三方开源组件。我们尊重这些组件的许可，特此致谢并履行署名与附许可义务。

## 1. 完整清单随发行包提供

每个发行包内附带完整的第三方许可清单（`NOTICE` / `THIRD-PARTY-NOTICES`），逐项列明组件名称、版本、许可证与版权声明，并附必要的许可全文。本页面为**摘要**；如与随包 NOTICE 不一致，以随包 NOTICE 为准。您也可通过下方邮箱索取。

## 2. 主要组件

| 组件 | 用途 | 是否随包分发 | 许可证 |
|---|---|---|---|
| Node.js | 捆绑的运行时 | 是（`node/`） | MIT（另含其自带组件，如 OpenSSL，Apache-2.0） |
| **MinGit（Git for Windows）** | 随包提供的 git，供 Agent 读写代码仓库 | 是，**仅 Windows 安装包**（`mingit/`） | **GPL-2.0-only**（未做修改，见第 3 节） |
| QuickJS（quickjs-wasi） | 脚本 / codemode 沙箱 | 是 | MIT |
| React / React DOM | 用户界面 | 是 | MIT |
| react-markdown / remark-gfm | Markdown 渲染 | 是 | MIT |
| yaml | 配置解析 | 是 | ISC |
| croner | 定时任务 | 是 | MIT |
| undici | HTTP 客户端 | 是 | MIT |
| lucide-react / qrcode.react | 图标 / 二维码 | 是 | ISC |
| 其余 npm 依赖（当前约 460 项） | 由上述组件引入 | 是 | 以随包 `NOTICE` 为准 |
| Vite / esbuild / TypeScript | 构建工具 | **否**（仅构建期使用） | MIT / MIT / Apache-2.0 |

> 精确版本随发行版本变化，以随包 `NOTICE` 记录的版本为准。
>
> **窗口内核由操作系统提供，不随包分发**：Windows 版调用系统自带的 Microsoft Edge，macOS 版调用系统自带 WebKit；这两者不是本软件的组成部分，因此不在本页列出。

## 3. 许可类型与合规

本软件采用的第三方组件以**宽松许可证**（MIT / ISC / BSD / Apache-2.0）为主。对于 Apache-2.0 组件，我们保留其 NOTICE 声明；对于其余组件，我们保留版权声明与许可全文。

其中有一个强著佐权组件，我们按 GPL 的要求单独说明：

- **MinGit（Git for Windows）· GPL-2.0-only · 仅 Windows 安装包附带**
  - 以**未修改的官方发布产物**（zip 原样解压）随包提供，位于安装目录 `mingit/`；构建时按官方发布页公布的 sha256 校验，该校验值与版本号记录在随包 `NOTICE` 中。
  - 本软件以**独立进程**方式调用它（`git.exe`），**不与本软件自有代码链接、合并或以其他方式组合成单一作品**；本软件自有代码仍适用 PolyForm Noncommercial 1.0.0。
  - 其许可全文随包分发：`mingit/LICENSE.txt`（并连同 `ucrt64/share/licenses/` 下各组件许可文本）。
  - 对应源码获取方式：随包 `NOTICE` 给出官方源码地址（Git for Windows 发布页）；如您需要源码副本，也可按第 7 节联系我们，我们将在合理时间内提供。

除上述组件外，发行包**不含** GPL / AGPL / SSPL 等其他强著佐权组件。如您发现疑似遗漏，请联系我们，我们将在下一版本中处置。

## 4. 未改动与可替换性

除非许可允许，我们**不修改**第三方组件的源代码；MinGit 即为原样分发的例子。对于许可要求保持可替换性的组件（如有），我们保持其独立与可替换，不使用内联或静态改写破坏该特性。

## 5. 获取许可全文

如您需要某个（些）组件的许可全文、版权声明或（若适用）源码获取方式，请联系我们，我们将在合理时间内提供。

## 6. 本网站所用字体

本官网自托管拉丁字体 **Instrument Sans**（SIL Open Font License 1.1），许可原文随字体文件提供：`/fonts/OFL-InstrumentSans.txt`。中文部分使用系统字体，不随站分发。

## 7. 联系方式

许可相关问题请联系：**988152321@qq.com**
