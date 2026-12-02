# 24 · macOS 正式版（精简版 / WKWebView 薄壳）自升级设计

> 状态：**设计方案，待拍板**（§9 四个问题）。
> 范围：只讨论 mac 正式发行线（`common/desktop/lite-macos/`，Swift 薄壳 + 系统 WKWebView）。
> **不含**已退役的 Electron 线（原 `common/desktop/updater.ts`）。
> 关联：`common/server/desktop-update.ts`（升级状态机）、`common/desktop/lite-macos/main.swift`（壳）、
> `common/desktop/lite-macos/build.mjs`（打包）、`23-桌面自升级简化链路设计与复盘.md`（Windows 侧结论）。

---

## 1. 现状（起点，逐条有代码依据）

| # | 事实 | 位置 |
| --- | --- | --- |
| N1 | 壳**不设** `PROTO_AGENT_DESKTOP`，后端因此不注册 `/api/desktop/update*`，界面上连「升级」段都不出现 | `main.swift:331-345`、`common/server/main.ts:106` |
| N2 | 即便设了，状态机**硬门槛** `platform !== "win32"` → 直接报"自动更新目前只支持 Windows 版" | `desktop-update.ts:122` |
| N3 | `openInstaller()` 只有 `win32 → explorer.exe` / 其余 `xdg-open`，darwin 会调一个不存在的命令 | `desktop-update.ts:658` |
| N4 | 包里没有 `update-feed.json`，`build.mjs` 连 `--update-url` 参数都不接 → `feedUrl = null` | `lite-macos/build.mjs`（无该分支） |
| N5 | 产物只有 dmg，没有 `latest.yml`（自研解析器要 `version/path/sha512/size`） | 同上 §⑤ |
| N6 | 包名与 `Info.plist` 用**壳版本**（`common/desktop/package.json` = 0.1.22），而界面/reconcile 用**平台版本**（根 `package.json` = 0.1.85） | `lite-macos/build.mjs:80,82,143`、`main.ts:108` |
| N7 | 壳没有"整体退出"的外部通道（Windows 精简版的 `quit.requested` 纸条在 mac 壳里没有读者） | `main.swift` 全文无 QUIT 纸条 |
| N8 | 数据目录 `~/Library/Application Support/ProtoAgent` 与程序目录分离 ✓（升级天然不碰 Agent / 会话） | `platforms/macos/os.ts` `dataHome` |

结论：**状态机、下载、sha512、落盘、跳过版本、启动对账这五件事 mac 可以 100% 复用**；
真正缺的只有三样：**平台闸门、换包动作、版本真相**。

## 2. 目标语义（与 Windows 完全对齐，不加新概念）

```text
启动后 ~30s 自动检查 / 每 6h 复查 / 用户手动检查
   ↓
available（只报告，不偷偷下载）
   ↓ 用户点「下载」
downloading → sha512 通过 → ready
   ↓ 用户点「安装」
installing：应用自己退出 → 换包 → 新版自动拉起
   ↓
新版启动 → reconcile 读安装目录 package.json → 追上就清 pending/旧包 → latest
```

五条不变量沿用 `23` 章（I1 失败出声 / I2 不假成功 / I3 磁盘是真相 / I4 安装器不依附于我们 / I5 一个安装目录一个后端一个窗口），
另加一条 mac 专有：

> **I6 换包者必须活在应用之外**：mac 上「换正在运行的自己」只能由应用退出后的外部进程做，
> 绝不在后端进程里 `ditto`/`rm -rf` 自己所在的 `.app`。

## 3. 换包动作：两条路径，一个状态机

`install()` 里的平台分支只有"怎么装"，其余（守卫、版本比较、pending、对账）一行不动。

### 3.1 主路径（P2）：helper 全自动换包

```text
install()
  ├ 复用现有守卫：recoverDownloaded() / 版本已追上 / 包还在不在
  ├ 定位目标：resolveTargetApp() —— 从 process.execPath 上溯找到 *.app（不猜 /Applications）
  ├ 目标父目录可写？
  │    ├ 可写 → 写 helper 脚本 → spawn detached → 后端回 installing → 写 update.requested 纸条
  │    └ 不可写 → 降级到 3.2（open dmg + 指引），原因写日志并显示
```

helper（`<data>/updates/apply-<ver>.sh`，由后端现写现用，纯 `sh`，不依赖任何运行时）职责：

| 步 | 动作 | 失败处理 |
| --- | --- | --- |
| 1 | 等应用退出：`kill -0 <appPid>` 轮询，最长 60s | 超时 → 写日志 + 放弃（不硬杀用户正在用的应用） |
| 2 | 解包：`ditto -x -k <zip> <tmp>`（见 §4） | 失败 → 日志 + 保留旧版，退出 |
| 3 | 换包：`mv "<目标>.app" "<目标>.app.old"` → `ditto <tmp>/Proto Agent.app "<目标>"` | 失败 → `mv` 回滚 → 日志 → `open` 旧版 |
| 4 | 自检：`codesign --verify --deep "<目标>"`（ad-hoc 只验完整性，不验身份） | 失败 → 回滚 |
| 5 | 重开：`open "<目标>"` | 打不开 → 日志里给出手动路径 |
| 6 | 清理：删 `.old`、删 `updates/<ver>`，结果写 `<data>/helper.log` | 删不掉只 warn（旧包不致命） |

**退出通道**：后端不 kill 自己的父进程。改为写 `<data>/update.requested` 纸条，
壳（Swift）读到后 `quitting = true` → 停后端（现有 `stopBackend` 的 SIGTERM 语义）→ `NSApp.terminate`。
这与 Windows 精简版 `quit.requested` 是同一套"纸条"语义，只是多一种意图（退出 + 重开）。

顺序天然安全：helper 第一步就是等应用消失，所以「先起 helper 还是先退应用」不需要严格排序；
后端在 spawn 成功后立刻回 `installing`（界面禁用按钮，防连点装出两个 helper）。

### 3.2 降级路径（P1，先上线的那一版）：交给 Finder

```text
install() → open <dmg>（detached，等价双击）
界面文案：「已打开安装包。把 Proto Agent 拖进 Applications，覆盖后重新打开即可完成升级。」
→ 用户覆盖 + 退出 + 重开 → 新版 reconcile 对账
```

理由：这条路上所有权限、Gatekeeper、签名问题都由系统处理，我们零风险；
缺点是体验比 Windows 差半步（用户要动手）。P1 的价值是**先把检查/下载/校验/面板/对账这条链路
在 mac 上跑通并有真实机器证据**，P2 只换最后一步。

### 3.3 不用 `sudo` / 不弹授权

mac 上不做 `osascript ... with administrator privileges`：那会把升级变成一次系统密码框，
且脚本内容对用户不可见（与 `23` 章「不引入自定义安装脚本」的用户决定冲突）。
不可写就降级，说清原因——与 Windows 的「打不开向导就把路径给用户自己跑」一致。

## 4. 升级包格式：zip（推荐）而不是 dmg

| | dmg（首次安装） | zip（升级） |
| --- | --- | --- |
| 制作 | `hdiutil create`（已有） | `ditto -c -k --keepParent --sequesterRsrc` |
| 升级时读取 | 要 `hdiutil attach` 挂载 → `/Volumes` 残留、Spotlight 索引、`detach` 失败都要处理 | `ditto -x -k` 直接解，无挂载 |
| 体积 | 略小（zlib-level 9） | 略大（约 3–8%） |
| 用户语义 | 拖拽 | 用户不接触 |

**一版两种产物**：`ProtoAgent-<平台版本>-arm64.dmg`（首次下载安装用）+ `.zip`（升级用）。
`latest.yml` 的 `path` 指向 zip。首装与升级两个入口各用各的格式，这是 mac 上的通行做法。

## 5. 版本真相：必须统一到"平台版本"（否则对账永远失败）

现状 N6 是个真 bug 面：dmg 叫 `Proto Agent-0.1.22-arm64.dmg`，装完界面显示 0.1.85，
`Info.plist` 也是 0.1.22（Finder「显示简介」和"关于"都会骗用户）。

改法：
- 包名 / `latest.yml.version` / `Info.plist` 的 `CFBundleShortVersionString` / 界面 / reconcile
  **一律用平台版本**（= payload 根 `package.json` = 仓库根 `package.json`）。
- 壳版本（`common/desktop/package.json`）降级为**纯内部构建号**，不进任何对外可见处。
- 破坏性：包名变了（`0.1.22` → `0.1.85`）。需要产品确认（§9-1）。

## 6. 代码改动清单

### 6.1 后端 `common/server/desktop-update.ts`（约 +80 行）

1. 平台闸门：`this.platform !== "win32"` → `!["win32", "darwin"].includes(this.platform)`；
   reason 文案按平台分（mac 无源时同样说"这个安装包没带更新源"）。
2. `openInstaller()` → `installStrategy()`：
   - `win32`：`explorer.exe <安装包>`（现状不动）
   - `darwin`：按 §3.1 写 helper + spawn + 纸条；不可写 → `open <dmg>`（§3.2）
   - 其他：`xdg-open`（Linux 另开设计，本章不涉及）
3. 新增 `resolveTargetApp()`：`process.execPath` → 向上找第一个 `*.app`；找不到就降级到 §3.2。
4. 日志路径：mac 有两个文件（`updater.log` + `helper.log`），`open-log` 改成打开目录。
5. `installRoot` / `readInstalledVersion` **不动**（payload 根的 `package.json` 在 mac 上同样是版本真相）。

### 6.2 壳 `common/desktop/lite-macos/main.swift`（约 +40 行）

1. 后端 env 加 `PROTO_AGENT_DESKTOP=1`（界面据此出现「升级」段）。
2. 监听 `<data>/update.requested`（1s 轮询即可，纸条不是热路径）：命中 → `quitting = true`
   → `stopBackend()` → 删纸条 → `NSApp.terminate(nil)`。
3. 启动时清**陈旧**纸条（写入时间超过 60s 的一律删并记一行日志），与 win launcher 同一套规则，
   否则上次失败的纸条会让新装好的应用一启动就自杀。

### 6.3 构建 `common/desktop/lite-macos/build.mjs`（约 +60 行）

1. 接 `--update-url` / `PROTO_AGENT_UPDATE_URL`，写 `Contents/Resources/app/update-feed.json`
   （与 win 精简线同一文件名、同一语义；没配就不写，界面明说"没带更新源"）。
2. 额外产出 zip（`ditto -c -k --keepParent --sequesterRsrc`）。
3. 生成 `latest.yml`：`version` / `path`（zip 文件名）/ `sha512`（base64，与 win 同编码）/ `size` /
   `releaseDate` / 可选 `releaseNotes`（`--release-notes <md>`）。
4. 版本统一（§5）：包名、`Info.plist` 用平台版本；`--skip-payload` 时也要从 payload 的 `package.json` 读版本，
   不能退回读壳版本。

### 6.4 发布（产品侧，与 win 同规矩）

- 新源目录 `releases/mac/`；一目录一份 `latest.yml`，不与 win / mac-electron 共用。
- 上传顺序：先 `.zip` 再 `latest.yml`；旧版永不删；`latest.yml` 不许被 CDN 长缓存。
- 新增 `common/scripts/publish-mac.mjs`（照 `publish-win.mjs` 抄：核对 `latest.yml` 的 `path`/`sha512`
  与本地 zip 一致，收拢成可直接上传的 feed 目录）。

### 6.5 界面 `common/ui/src/components/updater-panel.tsx`（约 +10 行）

- 逻辑不用改（mac 走同源 HTTP `/api/desktop/update*`）。
- 文案分支：mac 的「安装」=「重启并安装」；P1 期间 =「打开安装包」+ "拖进 Applications 覆盖后重新打开"。
- 降级原因是"目录不可写"时，界面把**目标路径**显出来（用户能自己拖过去）。

## 7. 签名 / 公证 / 权限（真实风险，必须提前说清）

| 风险 | 现实 | 对策 |
| --- | --- | --- |
| ad-hoc 签名（`codesign --sign -`） | 每次构建 cdhash 都变；升级后依赖 TCC 的授权（辅助功能、屏幕录制、完全磁盘访问、自动化）会被系统当"新程序"，需重新授予 | 写进升级说明；P3 上 Developer ID + 公证后才谈"自动装" |
| Gatekeeper | 我们自己下载的文件**没有** `com.apple.quarantine`，换包后不会弹"无法验证开发者" | 别改成浏览器/`curl -O` 之外的路径，也别给下载的文件补 quarantine 属性 |
| `/Applications` 可写性 | admin 用户可写；非 admin、装到 `~/Applications`、从外部卷运行 → 不可写 | 降级 §3.2 + 显示目标路径 |
| 换运行中的 bundle | `mv` 走 inode，运行中的进程不受影响；但**不能** `rm -rf` 正在跑的 `.app` | helper 先 `mv` 后 `ditto`，并保留 `.old` 用于回滚 |
| 路径含空格 | 装出来就是 `Proto Agent.app` | helper 全部变量加双引号（§7 验证项 6） |

## 8. 验证方案（真实 Mac，按顺序）

1. **链路**：本地 `python3 -m http.server` 当源 + `PROTO_AGENT_UPDATE_URL` 覆盖 → 检查 / 下载 / 进度 / 就绪。
2. **校验**：故意改坏 `latest.yml` 里的 sha512 → 必须拒收、报错、删半包（不装）。
3. **正向安装**：点安装 → 壳退出 → helper 换包 → 新版自启 → 日志出现"升级成功 a → b"；
   同时核对数据目录：`agents/`、`sessions/` 数量与升级前一致。
4. **回滚**：把 helper 的 `ditto` 换成必失败命令 → 必须恢复 `.app.old` 且旧版能开、无残留半包。
5. **降级**：把 `.app` 放到只读位置 → 必须走 §3.2 并说明原因。
6. **边界**：中文用户名、路径带空格、`~/Applications` 安装、非 admin 用户各跑一遍。
7. **纸条**：手工造一张 60s 前的 `update.requested` → 新版启动不得自杀（必须是删掉 + 一行日志）。

## 9. 分阶段与待拍板

| 阶段 | 内容 | 估时 |
| --- | --- | --- |
| P1 | 闸门 + feed + zip/latest.yml + 面板 + 对账 + `open dmg` 降级路径（§3.2） | 1 天（含真机验证） |
| P2 | helper 全自动换包 + 壳的 `update.requested` + 回滚/降级验证（§3.1） | 1.5–2 天 |
| P3 | Developer ID 证书 + 公证 → 才谈"默认自动装 / 保留 TCC 授权" | 外部依赖（证书与流程） |

待你拍板：

1. 版本号统一到**平台版本**（包名会从 `0.1.22` 变成 `0.1.85`）——同意吗？
2. P1、P2 一起上（约 3 天）还是 P1 先上、看真机反馈再 P2？
3. 升级用 **zip**（推荐）还是直接下发 dmg？
4. 是否接受"ad-hoc 签名阶段，升级后部分系统权限要重新授予"，并把它写进升级说明？

## 10. 实施状态（2026-10-23）

P1 与 P2 一并落地（§9-2 按「一起上」执行；§9-1 版本统一到平台版本；§9-3 升级用 zip）。

| 项 | 落点 | 状态 |
| --- | --- | --- |
| 平台闸门 `win32 \| darwin` | `common/server/desktop-update.ts` | 已实现 |
| mac 安装分支（helper + 纸条）/ 降级为手动 | 同上（`installMac` / `handOffMac` / `helperScript`） | 已实现，单测覆盖 |
| `.app` 上溯与目录可写判断 | 同上（`resolveAppBundle` / `canWriteDir`） | 已实现，单测覆盖 |
| 平台标记上报 `os=mac`、失败原因归一 | 同上（`osTag` / `reasonCode`） | 已实现，单测覆盖 |
| 壳读 `update.requested` + 启动清陈旧纸条 | `common/desktop/lite-macos/main.swift` | 已实现，**待真机验证** |
| `PROTO_AGENT_DESKTOP=1` | 同上 | 已实现 |
| `update-feed.json` / zip / `latest.yml` / 版本统一 | `common/desktop/lite-macos/build.mjs` | 已实现，**待真机出包验证** |
| 发布收拢与核对 | `common/scripts/publish-mac.mjs`、`npm run publish:mac` | 已实现，已在假源上验过 sha512/`path` 不匹配会拒收 |
| 面板文案（重启并安装 / 手动 / 目标路径） | `common/ui/src/components/updater-panel.tsx`、`desktop.ts` | 已实现 |
| 「打开升级日志」在 mac 上用 Finder 定位 | `common/server/routes/desktop.ts` | 已实现 |

**未验证（诚实记账）**：§8 的 1–7 全部要在真 Mac 上跑一遍才算数——尤其 3（正向安装）、4（回滚）、
7（陈旧纸条不自杀）。单测只能证明「起了什么、写了什么」，证明不了 `mv`/`ditto` 在运行中的 `.app`
上的真实行为。

**已知偏离**：§6.2-3 原写「启动时删超过 60s 的陈旧纸条」，实现改成**启动时无条件删**——
时间戳只能判「旧」，判不了「这个壳该不该听」；纸条只对写它的那一刻活着的壳有意义。

### 10.1 真机验证中发现并修掉的一个真 bug（单实例锁被后端继承）

`lite-macos/main.swift` 的 `acquireSingleInstanceLock()` 用 `flock` 做单实例，但那个 fd **没有
`FD_CLOEXEC`**，于是被 `startBackend()` 起的 node 后端继承了一份。壳被强杀 / 崩掉之后，那个孤儿后端
替死掉的壳「占位」，用户再打开只得到一句「已经在运行」——2026-10-23 在 Mac 上跑升级 e2e 时撞到
（换包后 `open` 新版，新版立刻退出）。修法一行：`fcntl(fd, F_SETFD, FD_CLOEXEC)`。

同时给助手脚本加了「拉起验尸」：`open` 后隔 6 秒看进程在不在，不在再补一次 `open` 并记日志——
单实例锁这条路以后就算再撞上，用户也不会得到一个「什么都没在跑」的桌面。
