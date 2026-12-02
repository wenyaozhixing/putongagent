# macOS 精简版（WKWebView 薄壳 + 系统 WebKit）

macOS 上「安装包为什么能小一个数量级」的答案和 Windows 一样：**不自带浏览器内核**。
macOS 系统里有 WebKit（Safari 的内核），`WKWebView` 就是它——用它开窗，内核体积就是 0。

| 方案 | 内核 | dmg |
|---|---|---|
| 自带内核的桌面壳 | 自带 Chromium | 179 MB（装完 578MB） |
| **本目录（Swift 薄壳 + WKWebView）** | 用系统 WebKit，0 | 见 §4 实测 |

本目录就是那个薄壳：一个 Swift 启动器（`main.swift`）+ 一个组装脚本（`build.mjs`）。

## 1. 装出来的东西

```text
Proto Agent.app/Contents/
  MacOS/ProtoAgent        启动器（Swift，143KB）：起后端 → 等端口 → 开窗；单实例、托盘、看门狗
  Resources/AppIcon.icns  应用图标（由 common/desktop/resources/icon.png 现做）
  Resources/trayTemplate.png  菜单栏模板图
  Resources/app/          payload（与 Windows 精简包同一套）：dist/、common/ui/dist/、node_modules/、node/node、
                          meta-agent/、LITE 标记
```

数据目录与 Windows 精简包、平台安装态默认值**是同一个**：
`~/Library/Application Support/ProtoAgent`（`platforms/macos/os.ts` 的 `dataHome`）。
换包不换数据——智能体、模型 Key、会话都还在。日志：

| 文件 | 内容 |
|---|---|
| `launcher.log` | 启动器：起后端、端口、重启、退出 |
| `backend.log` | 后端 stdout/stderr（超过 4MB 自动轮转成 `.1`） |

## 2. 怎么打

**必须在 macOS 上**（要 `swiftc`、`hdiutil`、`iconutil`，payload 里是 darwin-arm64 的 node）：

```sh
node common/desktop/lite-macos/build.mjs        # 一条命令：payload → 编译 → .app → 签名 → dmg + 升级 zip + latest.yml
```

常用开关：

| 开关 | 用途 |
|---|---|
| `--payload <dir>` | 复用已有 payload（默认 `release/macos/lite/payload`） |
| `--skip-payload` | 不重跑 `package.mjs`，直接拿 `--payload` 那份（改壳时省 2 分钟） |
| `--keep-work` | 保留中间目录（里面有装好的 `.app`，可以直接拖进 /Applications 试） |
| `--out <dir>` | 产物目录，默认 `release/macos/lite/`（见 `common/scripts/release-dirs.mjs`） |
| `--update-url <url>` | 升级源（写进 payload 的 `update-feed.json`），不给就不带源、界面明说无法在线升级 |
| `--update-api <url>` | 更新接口（统计 / 灰度；可选，不给就只走清单） |
| `--release-notes <md>` | 升级说明文件（写进 `latest.yml`），只给文件名即可 |

## 3. 启动器做了什么（`main.swift`）

| 事 | 怎么做的 |
|---|---|
| 起后端 | `<Resources>/app/node/node <Resources>/app/dist/common/server/main.js`，`API_PORT=0` |
| 等端口 | 轮询 `<数据目录>/runtime/listen.json`（后端 `listen()` 回调里写它；比猜端口可靠） |
| 开窗 | `WKWebView` 加载 `http://127.0.0.1:<port>/` |
| 关窗 | **隐藏**，Agent 与定时任务继续跑；真退出走菜单栏图标 / ⌘Q |
| 托盘 | `NSStatusItem`：打开主窗口 / 打开数据目录 / 退出 |
| 单实例 | `flock` 住 `<数据目录>/launcher.lock`，第二个实例提示后退出 |
| 后端崩了 | 指数退避重启（1→2→4→8→10s 封顶），起来后重新加载页面（`PROTO_AGENT_SUPERVISED=1`） |
| 外链 | 非 127.0.0.1/localhost 的 http(s)、`mailto:` 一律交给系统（`NSWorkspace`），应用窗口不跑偏 |
| 编辑键 | 装了标准 Edit 菜单：界面里 API Key 输入框的 ⌘C/⌘V/⌘A 要靠菜单项进 responder 链 |
| PATH | 补 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.npm-global/bin`（Finder 启动的 app 只有 `/usr/bin:/bin`） |

**刻意没做**的一件事：

- **不注入 `window.protoAgentDesktop`**（那是旧 preload 时代的那层桥）。界面是普通网页，不需要它；
  精简线一律走 HTTP（`/api/desktop/*`），两条精简线口径一致。

反过来说，`PROTO_AGENT_DESKTOP=1` **是设的**：界面据此出现「升级」段，后端注册 `/api/desktop/update*`。
换包本身不由本壳做（见 §6.1）。

## 4. 实测（M4 / macOS 26.3 / 壳 0.1.22 / 平台 0.1.47）

_size 与 dmg 体积在 §7 的表格里，随包内容变化；这里只留结论：_

- 后端在 Mac 上真跑通：`/api/health` OK、`/api/platform` 报 `os: darwin`、版本与根 `package.json` 一致。
- 界面渲染：无头 WKWebView 快照（`skills/platform-macos-release/wkwebview-snapshot.swift`）里 UI 完整。
- **GUI 窗口/托盘没在 SSH 里验过**：那台 Mac 的 console user 不是 `ylb`（`NSScreen.screens.count == 0`），
  AppKit 在等 WindowServer。所以「窗口长什么样、托盘点了怎样」只能人在桌面上验。

## 5. 安装与第一次打开

未签名（没有 Apple 开发者证书）+ 未公证，所以系统会拦一次：

1. 双击 dmg，把 **Proto Agent** 拖进 Applications；
2. 第一次打开要**右键 → 打开**（或 `xattr -dr com.apple.quarantine "/Applications/Proto Agent.app"`）。

`codesign --force --deep --sign -` 是**必须**的：arm64 上未签名的可执行文件会被内核直接杀掉，
用户看到的提示是「应用已损坏」。ad-hoc 签名只是让它能被跑起来，不等于已签名/已公证。

## 6. 在线升级（与 Windows 精简包同一套状态机）

检查 → 下载 → sha512 校验 → 落盘 → 用户点「重启并安装」→ 换包 → 重开 → 启动时对账，
这五步三平台共用一份代码（`common/server/desktop-update.ts`），mac 只多一个「安装」分支。
设计：`docs/详细设计/24-macOS正式版升级设计.md`。

### 6.1 换包必须由应用之外的进程做（不变量 I6）

```text
点「安装」→ 后端写 updates/<ver>/apply.sh 并起它 → 后端写 <数据目录>/update.requested
         → 壳读到纸条 → 停后端 → 退出（NSApp.terminate）
apply.sh：等应用消失（最长 60s）→ ditto -x 解 zip → mv 旧 .app → ditto 新 .app
         → codesign --verify 自检 → open 新 .app → 删 .old / 删包 / 删自己
```

- **绝不 `rm -rf` 正在运行的 `.app`**：先 `mv`（走 inode，运行中的进程不受影响），失败就回滚 `.old`。
- 壳启动时**无条件清掉**遗留的 `update.requested`：纸条只对写它的那一刻活着的那个壳有意义，
  不认时间戳（时间戳只能判「旧」，不能判「这个壳该不该听」）。
- 换不了就**降级为手动**，不假装在装：找不到 `.app`、包不是 zip、`/Applications` 不可写
  （非 admin 用户、装到 `~/Applications`、只读卷）时，在 Finder 里亮出升级包、把目标路径写进界面。

### 6.2 一版两个产物

| 产物 | 用途 | 怎么来的 |
|---|---|---|
| `ProtoAgent-<平台版本>-arm64.dmg` | 首装（拖进 Applications） | `hdiutil create` |
| `ProtoAgent-<平台版本>-arm64.zip` | **升级**（`latest.yml` 的 `path` 指向它） | `ditto -c -k --keepParent` |
| `latest.yml` | 升级清单（`version` / `sha512`(base64) / `size`） | build.mjs 写 |

升级不用 dmg：`hdiutil attach` 会带来 `/Volumes` 残留与 detach 失败，而 zip 用 `ditto -x -k` 直接解。

### 6.3 版本真相 = 平台版本

包名、`Info.plist` 的 `CFBundleShortVersionString`、界面显示的、`latest.yml` 比的、启动对账读的
全是**平台版本**（payload 根 `package.json`）。壳版本（`common/desktop/package.json`）只是内部构建号，
不再对外可见——曾经包名是壳版本 0.1.22、界面显示 0.1.8x，用户「关于」里看到的和下载到的对不上。

### 6.4 发布

```sh
npm run package:mac:lite     # 出 dmg + zip + latest.yml（源 = releases/mac/）
npm run publish:mac          # 核对 sha512/path 后收拢成可直接上传的目录
```

上传规矩与 Windows 线一致：`.zip` 先传、`latest.yml` **最后**传且不许被 CDN 长缓存、旧版本永不删。
`latest.yml` 与 zip 必须在**同一个目录**，一个源目录只放一份清单。

### 6.5 真实限制（都不是代码能绕的）

| 限制 | 后果 | 现状 |
|---|---|---|
| ad-hoc 签名（`codesign --sign -`） | 每次构建 cdhash 都变 → 辅助功能 / 屏幕录制 / 完全磁盘访问的授权升级后要重授 | 写在升级提示里；上 Developer ID + 公证后才谈「默认自动装」 |
| `/Applications` 可写性 | 非 admin 用户、`~/Applications`、只读卷 → 换不了 | 降级手动 + 显示目标路径 |
| Gatekeeper | 我们下载的 zip **不带** `com.apple.quarantine`，换包后不会弹「无法验证开发者」 | 别改成浏览器下载的路径 |

## 7. 还没做 / 已知边界

- **不带 `npm prune` 之外的瘦身**：`node_modules` 仍是完整一份（195MB）。Windows 精简包靠
  esbuild 把后端打成单文件省掉它（338MB → 56MB）；macOS 这条线要不要同样处理，等
  「壳能不能用」这件事定了再说（`common/desktop/lite/build.mjs` 里那套 bundling 现在只服务 Windows）。
- **不带 git**：macOS 自带 `/usr/bin/git`（Xcode Command Line Tools），不需要像 Windows 那样捆 MinGit；
  但**没装 CLT 的机器没有 git**，那时「创建智能体」会降级并说人话（与 Windows 同口径）。
- **下载**：`WKWebView` 的下载需要 `WKDownloadDelegate`，现在没接——界面里点「导出/下载」不会有反应。
- **通知**：没接 `UNUserNotificationCenter`，托盘只能表达「有没有窗口」，不弹系统通知。
- **Intel mac**：`build.mjs` 直接拒绝 `--arch x64`（未验证），别默认「打出来就是通用包」。

## 8. 与其它打包线的关系

| 线 | 脚本 | 产物目录 |
|---|---|---|
| **macOS 精简包（本目录）** | `release.sh --lite` → `common/desktop/lite-macos/build.mjs` | `release/macos/lite/` |
| Windows 精简包 | `package:win:lite` → `common/desktop/lite/build.mjs` | `release/windows/lite/` |
| Linux（无桌面壳） | `package:linux` → `common/scripts/release.mjs` | `release/linux/` |

各线产物目录互不重叠（`common/tests/release-dirs.test.ts` 守着）——同名安装包落进同一个目录会
静默互覆，那种错要到用户装完才发现。
