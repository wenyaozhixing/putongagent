# Windows 精简版（NSIS + 系统 Edge）

Windows 安装包的体量几乎全卡在**浏览器内核**上：自带一份内核就是 300MB+。

| 方案 | 内核 | 安装包 |
|---|---|---|
| 自带内核的桌面壳 | 自带 Chromium 316MB | 250–340MB |
| **本目录（NSIS + 系统 Edge + 自带 MinGit）** | **用系统自带，0MB** | **约 56MB（53 MiB；0.1.47 加固后实测 55.9MB）** |

逻辑：Windows 10/11 都自带 Edge（WebView2 同源内核），用 `msedge.exe --app=` 开一个没有地址栏的独立窗口，
内核体积就不用进安装包了。省下来的 300 多 MB 不是"优化"，是"不重复带一份系统已有的东西"。

## 装出来的东西

```text
%LOCALAPPDATA%\Programs\ProtoAgent\
  ProtoAgent.exe        启动器（极薄外壳，只负责 ExecShell 起 node）
  node.exe              自带 node（90MB，压缩后约 30MB——包里最大的一块）
  server.mjs            后端，esbuild 打成的单文件
  dist\common\server\cli\  workflow.js / schedule.js / agents.js（也是单文件）
  launcher.js           启动器主体：起后端 → 等端口 → 开窗；单实例、托盘、装更新也在这里
  shell.ps1             托盘图标 / 系统弹框 / 把已有窗口叫到前面（走 .NET，不带 GUI 框架）
  common\ui\dist\       前端产物
  deps\claude-agent-acp\ （仅 --with-claude-acp 变体）预装的 ACP 驱动，启动器经 PROTO_AGENT_BUNDLED_DEPS 交给后端
  meta-agent\           模板资产
  photon\photon_rs_bg.wasm  图片缩放用的 wasm（单文件 bundle 里它不在，要单独带着）
  image-resize-worker.js    图片缩放 worker（单文件 bundle 里它不在；带了缩放就不占后端主线程）
  update-feed.json      这个包带的升级源（没配就写空，界面会直说没带源）
  mingit\               自带的 git（MinGit，git 官方的最小 Windows 发行版）——用户机器上不必装 git
    cmd\git.exe         入口；启动器把 `mingit\cmd` 挂到 PATH 最前面
    LICENSE.txt         GPL-2.0 全文（随包分发的第三方二进制，NOTICE 里有单独一节）
  LITE                  精简包标记（后端据此只保留 pi-sdk + 随包 dsh 两个运行时）
  NOTICE / node\LICENSE 合规产物（第三方清单 + node 许可，必带）
%LOCALAPPDATA%\ProtoAgent\   ← 数据目录（与安装目录分开，升级/重装不动它；与 macOS 精简包同一套口径）
  updater-state.json    升级状态（上次检查、跳过的版本、已下载的那个包）
  updater.log / launcher.log
  updates\              下载下来的安装包（按版本分目录，装完就删）
```

> 0.1.40 及更早版本的数据目录叫 `%LOCALAPPDATA%\PutongAgentLite`。新版首次启动会把它整体迁移到
> `ProtoAgent`（搬不动就复制；再不行本次退回旧目录继续用，下次重试）。迁移后的旧目录若还在，会改名成
> `PutongAgentLite.migrated` 留作备份。

## 怎么打

**一条命令**（在 Windows 上，见 `build.mjs` 头部注释）：

```text
npm run package:win:lite          # = node common/desktop/lite/build.mjs --update-url <OSS 源>
```

它依次做：`npm run build` → esbuild 把后端与三个 CLI 打成单文件 → 组装 payload → 合规产物 →
`makensis` 两次（启动器 exe、安装包）→ 生成 `latest.yml`。产物落 `release/windows/lite/`，
里面就是可以上传 OSS 的两个文件（安装包 + `latest.yml`）。

常用开关：`--skip-build`（只重打包）、`--release-notes <md>`（写进 latest.yml 的更新说明）、
`--keep-work`（留着中间目录排查）、`--mingit <zip|解压目录>`（用自己的那份 git，见下）、
`--mingit-cache <目录>`（缓存位置，默认 `release/windows/mingit-cache/`）、
`--pi-docs full|docs|none`（默认 `docs`：带 pi 的 README/docs，examples 只留说明占位）、
`--no-minify` / `PROTO_AGENT_NO_HARDEN=1`（退回可读产物）。

**代码加固**：`server.mjs` 与三个 CLI 默认用 esbuild 压缩（`minify + keepNames + legalComments:none`），
压缩前的 sourcemap 只写到 `release/symbols/<version>/windows-lite/`（**包外、勿发布**）。
包内会剥掉 `sourceMappingURL` 注释；排查线上堆栈时用这份私有 map 符号化，不要把 map 放回安装包。
完整计划与取舍见 [`build/code-hardening.md`](../../../build/code-hardening.md)。

### 预装 claude-acp（`--with-claude-acp`）

标准包**不预装** `@agentclientprotocol/claude-agent-acp`（约 70MB 解包）：它只是 Claude Code 的 ACP
驱动，多数人用不到，用户需要时点「接入」再由平台下载即可。需要开箱即用的发行变体可以加：

```text
node common/desktop/lite/build.mjs --with-claude-acp --update-url <OSS 源>
# 产物默认落 release/windows/lite-acp/，不覆盖标准包
```

构建时用打包机自己的 npm 执行与运行时「接入」**完全相同**的命令（`--omit=optional`，省掉 Anthropic
那个 255MB 的平台专用 CLI），装进 `payload\deps\claude-agent-acp\`。启动器把 `deps` 目录经
`PROTO_AGENT_BUNDLED_DEPS` 传给后端；`findInstalledCommand()` 的查找顺序是「数据目录里用户后来装的
那份 → 包内预装的这份 → PATH」，所以预装不会挡住用户自己更新/重装。

注意：**驱动 ≠ Claude Code**。目标机器上仍然要装 `claude` CLI（平台不分发它）；没有 `claude` 时这一行
会如实显示「需先装 claude」，而不是假装可用（`AcpRuntimeAdapter` 的健康检查包含这条前置条件）。

`makensis` 优先用环境变量/`PATH` 上的那份；打包机上历史遗留的 NSIS 缓存在
`C:\dev\eb-cache\nsis\nsis-3.0.4.1\makensis.exe`，`build.mjs` 会把它当兜底路径（也可用 `MAKENSIS`
显式指定）。没有 NSIS 时装一个即可——它只是构建期工具，不进安装包。

### 自带的 git（MinGit）

**用户机器上不需要装 git**：包里带一份 MinGit，装在 `mingit\`，启动器把 `mingit\cmd` 挂到 PATH 最前面，
平台所有 `git` 子进程（Agent 仓库 / 派生快照 / 自进化提交）用的都是这一份。

为什么必须自带：Windows 上没有 git 是常态（实测一台全新 Windows 就没有），而 git 是硬依赖——
没有它「创建智能体」整条路断（0.1.39 起至少会说人话，但那仍然是"功能没了"）。
MinGit 是 git 官方的最小发行版，解压即用、不写注册表、不需要管理员权限，正好放进安装目录。
**只挂 `mingit\cmd`，不挂 `ucrt64\bin`**：后者一整套 mingw 工具（ssh / curl / openssl…）会盖掉用户系统的同名程序。

版本 / URL / sha256 的单一事实来源是同目录的 **`mingit.json`**（换版本只改它）：

| 项 | 现在 |
|---|---|
| 版本 | 2.56.0.2（MinGit 64-bit，非 busybox） |
| 镜像 | npmmirror 优先、GitHub 兜底（两个 URL 的 sha256 相同，互为兑底） |
| 体积 | zip 约 38 MiB；解包后约 96 MB / 373 个文件 |

构建时按这个顺序拿：`--mingit <zip|目录>` → 缓存（`release/windows/mingit-cache/`，第二次起不再下载）
→ 按 `mingit.json` 的 URL 下载。**每条来源都校验 sha256**，最后在打包机上真跑一次 `git --version`，
失败就不出包。

> 为什么 URL 要分优先级：实测 Windows guest **下不动 GitHub 的 release 资源**
> （`curl https://github.com/...` 能返回 200，但带重定向的下载一律 0 字节），而 npmmirror 的
> git-for-windows 镜像能跑满 3MB/s。

### 为什么能这么小

| 一块 | 完整版 | 精简版 |
|---|---|---|
| 浏览器内核 | 自带 Chromium 316MB | 用系统 Edge 的 app 模式，0 |
| 依赖目录 | `node_modules` 340MB | esbuild 单文件 ~10MB（压缩后；真用到的只有 5%） |
| 声明的运行时 | 五个 | 一个（pi-sdk） |
| git | 要求用户自己装 | 自带 MinGit（解包 ~96MB，压缩后 ~30MB） |

## 升级是怎么走的

分家：**检查、下载、打开安装向导都在后端**（`common/server/desktop-update.ts`），
**换文件、退出、重新拉起由官方安装器做**（`installer.nsi` 的 `CloseRunningApp` + `ExecShell open`）。

```text
启动/每 6h → 后端读 update-feed.json 里的源 → 取 latest.yml 比版本
           → 后台下载到 <数据目录>\updates\<版本>\ → sha512 校验（对不上就丢掉，不留半个包）
           → 界面「设置 → 升级」显示「可以安装」
                         ↓
   用户点「安装 X」→ 后端把下载好的 exe 用系统方式打开（普通窗口，不 /S、不 /D=）
                         ↓
   用户在向导里点「安装」→ 安装器往数据目录写 quit.requested → 启动器收尾退出
                         ↓
   安装器覆盖文件 → 装完 ExecShell open 新版 → 新进程读安装目录里的版本号对账
```

**唯一真相是安装目录里的 `package.json` 版本号**：新进程发现它已经追上待装版本，就清掉待装标记
与旧包、记一笔"升级成功"；没追上（用户在向导里点了取消）就维持「可以安装」，包留着随时再试。
没有安装锁、没有待装纸条、没有隐藏的安装脚本、没有计划任务——0.1.49~0.1.54 那套自己发明的
升级协议每一步都要跟控制台/作业对象/引号规则/杀软搏斗，已经整条删掉（`docs/详细设计/07` §0）。

下载完启动器还会问一句「现在装 / 稍后」；选「是」就是调后端的 install 接口把向导打开，选「稍后」
就调 skip 接口把这个版本记下来，不再反复打扰。`PROTO_AGENT_NO_PROMPT=1` 可以彻底关掉这个框
（无人值守部署用）。

**源逐线独占**：公开精简包读 `…/releases/win/`，随包 dsh 的测试变体读 `…/releases/win-dsh/`
（定义在 `common/scripts/release-dirs.mjs` 的 `feed`，`npm run publish:win*` 会把该传的地址打出来）。
共用一个源 = 一个目录里只能放一份 `latest.yml`，把测试版的清单传上去，装了公开版的用户就会被升成测试变体。

## 退出是怎么走的

精简版里「关窗」只是收进托盘（Agent 与定时任务还在跑），真正的退出只有一条路：

```text
托盘菜单「退出」 ──┐
安装器 CloseRunningApp ──┼→ 写 <数据目录>\quit.requested → 启动器看到（fs.watch，毫秒级；3 秒轮询兜底）→ 关窗、停后端、退托盘、退出
界面 POST /api/desktop/quit ──┘
```

**点完「退出」到进程真的走掉之间，壳一直占着单实例互斥量**（它在等启动器把后端收干净）。
这段时间里再双击桌面图标，新壳不能只把请求丢给那个正在退出的旧壳就退出——那样用户看到的是
「点了没反应，得再点一次」。所以新壳会先请旧壳开窗，2 秒内没响应就等它让出互斥量、自己接着启动
（`shell/Shell.cs` 的 `TakeOverQuittingInstance`）。

最后那条是给**首启条款门**用的：精简版没有 preload 桥（界面是系统 Edge 里的普通网页），
但「不同意，退出」必须在精简包里也能真的退出——所以后端在启动器拉起时（`PROTO_AGENT_LAUNCHER=1`）
多注册一个 `POST /api/desktop/quit`，只负责写那张纸条（`common/server/routes/platform.ts`）。
没有启动器（源码检出 / 浏览器）时不注册，界面就不会摆一个按下去没反应的按钮。

## 两条硬规矩

1. **名字里不带 "lite"**：Windows 版对用户就是一个产品，界面和 API 里也没有"运行时"这一层。
   装完的桌面快捷方式、「应用和功能」里都叫 `Proto Agent`。`LITE` 标记只用来告诉后端少留运行时，
   不进任何用户可见的名字。
2. **升级不留双份**：老安装目录 `ProtoAgentLite` 会被 `installer.nsi` 的 `CleanLegacy` 静默清掉
   （先跑它自己的卸载器，再 RMDir 兜底），否则「应用和功能」里会出现两条同名产品。

## 启动器在 Edge 上关掉的东西

窗口是真 Edge（app 模式），所以 Edge 自带的那些弹窗会盖在界面上。都在 `launcher.js` 里关：

| 弹窗 | 怎么关 |
|---|---|
| 首次运行向导 | `--no-first-run --no-default-browser-check` |
| 「是否翻译此页面」 | `--disable-features=Translate,TranslateUI,msTranslate` |
| 「保存密码吗」气泡 | 启动前把**专用配置**（`%LOCALAPPDATA%\ProtoAgent\edge-profile`）的 `Default\Preferences` 写成 `credentials_enable_service=false` + `profile.password_manager_enabled=false` |

最后一条为什么不能靠命令行：界面里的 API Key / 智能体密码是**真 `<input type="password">`**，Edge 把它认成登录表单，
提交时就弹气泡（实测还会把「提供商」那个文本框当用户名）。气泡是 Edge 的原生 UI，CSS 藏不掉；
Chromium 也没有对应开关（`--disable-features` 里没有任何 feature 能关它），只有 prefs / 企业策略两条路。
策略会连用户日常 Edge 一起禁掉密码保存，所以写进我们自己的那份配置（独立 `--user-data-dir`），不影响用户平时的浏览器。
写文件必须在启 Edge **之前**——Edge 运行中会覆盖 `Preferences`。

## 还没做 / 已知边界

- **装出来的包自带 git**（MinGit，见上）：目标机器**不需要装 git**。剩下的边界是：包里的 git 万一缺失
  （手工删了安装目录里的 `mingit\`、或安装损坏），后端会降级启动并**说人话**（0.1.39 起：缺哪个软件、
  一行命令怎么装、装完重启、已有数据不动），界面同时挂提示条——降级本身是兑底，不是常规路径。
- **托盘与弹框只在有桌面会话时有效**：`shell.ps1` 走 .NET WinForms，起不来就退回"关窗即退出"，
  日志里会写明；SYSTEM 会话（session 0）下测不了这两样。
- **macOS 有对应的兄弟线**（`common/desktop/lite-macos/`）：那边用 Swift 薄壳 + 系统 `WKWebView`，
  同一套思路（不自带内核）。Linux 不发桌面壳，只有 `tar.gz` + `start.sh`。
- **签证书**：未签名时首次安装会被 SmartScreen 拦一下（与升级无关，升级用的是自家 OSS）。
