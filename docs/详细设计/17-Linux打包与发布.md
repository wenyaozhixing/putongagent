# 17. Linux 打包与发布

> **版本：** v1.0
> **状态：** 设计（待评审）
> **关联：** `16-多平台架构与发布方案.md`（三层结构、平台层、Windows 发布）、`07-存储详细设计.md`、`09-安全与审计详细设计.md`

16 讲了"一份代码 + 薄平台层 + 每平台一个可选的壳"，并且明确 **Linux / macOS 安装包本次不排**。本文只补 **Linux 怎么发**：交付什么、装到哪、数据放哪、怎么起、怎么升级、不做哪些。

**前提**：16 §六 那 9 个接口与 `common/` `platforms/` 两分已在 Linux 上落地并验证（单端口同源、`dataHome()`、adopt 迁移、Node 启停脚本、payload 组装）。本文不重复架构，只谈发行。

---

## 一、目标与边界

**目标**：Linux 用户拿到一个东西，装上（或解开）就能用浏览器干活；和 Windows/macOS 用户看到的是**同一个 UI**（单端口同源，UI 零差异）。

**本方案交付**：

1. **tarball**（主）—— 免 root、解压即用、捆绑 node。
2. **.deb**（辅）—— Debian/Ubuntu 的菜单集成 + systemd user 服务。
3. **AppImage**（可选，后置）—— 单文件下载。

**本方案不做**：Flatpak / Snap（见 §十二）、图形安装器、把 UI 塞进 Electron（16 §7.3：Linux 没有壳）。

---

## 二、Linux 的形态：启动器 + 系统服务 + 浏览器

**Linux 上没有 Electron 壳。这不等于"缺一个壳"，而是壳本来就是可选的**（16 §7.4）。Linux 用三样东西替代 Windows/macOS 壳的三项职责：

| 壳的职责（16 §7.1） | Windows / macOS（Electron） | Linux |
|---|---|---|
| 启动核心 | 主进程起 sidecar | **启动器** `proto-agent` 起服务 |
| 给一个入口（窗口 / 浏览器） | `BrowserWindow.loadURL` | **`xdg-open`** 打开系统浏览器 |
| 管生命周期（单实例 / 自启 / 退出） | 单实例锁 / 托盘 / `setLoginItemSettings` | **单实例锁** + **systemd `--user`** + `.desktop` 自启项 |

**关键收益**：三者都作用在**同一个核心**上——所以"Linux 版"不是另一套实现，而是同一份 payload 换了个入口。这也是"多平台 vs 多版本"的分界（16 §9.1）。

---

## 三、产物布局：安装目录 ≠ 数据目录

沿用 16 §3.3 的两分布局，Linux 的落点如下。

**① 安装目录（只读）**

```text
<安装目录>/                     # tarball: 解到哪算哪；deb: /opt/proto-agent
├── bin/proto-agent             # 启动器（见 §六）
├── node/                       # 捆绑的 vanilla node（ABI 与原生件绑定，见 §七）
├── dist/                       # 后端**编译产物**（dist/common、dist/platforms，tsc 出的 .js）
├── common/ui/dist/             # 前端**编译产物**（vite 出的静态文件）
├── common/scripts/             # 启动器/启停脚本（server.mjs），原样发布
├── meta-agent/                 # 只读种子（原样发布的资产；首次启动复制进数据目录）
├── node_modules/               # 后端依赖（原生件按平台解包）
└── LICENSE / VERSION
```

> **只发编译产物，不发源码。** payload 里没有一个 `.ts`：后端是 `dist/` 下的 `.js`，前端是 `common/ui/dist` 的构建结果。`meta-agent/`、`common/scripts/` 是**按原样发布的资产与脚本**（本来就是 JS / Markdown，没有编译这一步）。
> `common/desktop/`（Electron 壳）**不进这个 payload**——壳由各平台单独打包（16 §七），Linux 不需要；`platforms/` 已经编进 `dist/platforms/`。

**② 数据目录（可写，每用户）**

```text
$XDG_DATA_HOME/proto-agent/     # 缺省 ~/.local/share/proto-agent
├── agents/                     # 用户建的 Agent（各自 git 仓库）
├── meta-agent/                 # 从种子复制出来的可写副本
├── runtime/                    # sessions / schedules.json / listen.json
└── model-connections.json
```

**两条铁律**（与 Windows 一致）：

- **升级 / 卸载不动数据目录。** Agent 是不可再生的用户资产。
- **安装目录只在安装时写一次。** 运行期任何写入都去数据目录 / XDG 运行时目录。

---

## 四、XDG 落点（Linux 特有的那部分）

Linux 的"平台差异"在发行层几乎全是 **XDG 规矩**。一次列全，免得散落：

| 用途 | 位置 | 说明 |
|---|---|---|
| 数据（agents / runtime / model-connections） | `$XDG_DATA_HOME/proto-agent`（缺省 `~/.local/share/proto-agent`） | 已由 `platforms/linux/os.ts` 的 `dataHome()` 实现 |
| **pid / 单实例锁** | `$XDG_RUNTIME_DIR/proto-agent/`（缺省 `/run/user/<uid>/proto-agent`） | **要改**：现在 `server.mjs` 把 pid 写在 `<repo>/.run/` |
| **日志** | `$XDG_STATE_HOME/proto-agent/logs/`（缺省 `~/.local/state/proto-agent/logs`） | **要改**：同上，现在在 `<repo>/.run/*.log` |
| 桌面项 | deb：`/usr/share/applications/proto-agent.desktop`；tarball：`~/.local/share/applications/` | 菜单/启动器里能搜到 |
| 开机自启 | systemd user unit 的 `WantedBy=default.target`，或 `~/.config/autostart/*.desktop` | 等价于 Windows 启动项 / macOS 登录项 |
| 捆绑 node 的 PATH | 启动时注入子进程（见 §七） | 与 Windows 一致 |

> `XDG_RUNTIME_DIR` 在登出时会被清空——这正合 pid/lock 的意（跨登录不残留）。日志放 state 目录才留得住。

---

## 五、三种交付形态

### 5.1 tarball（主）

```text
proto-agent-<version>-linux-<arch>.tar.gz      # arch: x64 | arm64
proto-agent-<version>-linux-<arch>.tar.gz.sha256
```

- 用户：`tar -xzf … -C ~/apps && ~/apps/proto-agent/bin/proto-agent`
- 首次运行：`bin/proto-agent` 检查依赖 → 起服务 → `xdg-open` 打开浏览器。
- 升级：解到新目录、改软链；数据目录不动。
- **这是唯一"零依赖、零 root"的形态**，也是 CI 必须产出的那一份（§九）。

### 5.2 .deb（辅）

```text
proto-agent_<version>_<arch>.deb
```

- 装到 `/opt/proto-agent`（只读），`/usr/bin/proto-agent` 软链到启动器。
- 附带：
  - `/usr/share/applications/proto-agent.desktop`（菜单项）
  - `/usr/lib/systemd/user/proto-agent.service`（`--user` 单元，不 enabled）
  - `postinst` 只提示"运行 `proto-agent --service` 启用自启"，**不擅自启用**。
- 卸载（`apt remove`）：**只删安装目录与桌面项，不碰数据目录**。
- `.rpm` 用同一套文件清单，后置。

### 5.3 AppImage（可选，后置）

单文件、免安装，双击即用。它把 tarball 的内容塞进一个自解压镜像，启动器逻辑同 §六。
**后置理由**：我们的"应用"是浏览器访问的服务，AppImage 的 GUI 语义对不上，收益不如 tarball 明显。要发就发，但排在 tarball/deb 之后。

---

## 六、启动器行为（`bin/proto-agent`）

一个薄壳，只做四件事，**不做业务**：

```text
proto-agent              起服务 → 等就绪 → xdg-open 打开浏览器 → 前台守着
proto-agent --service    （卸载后）安装并启动 systemd --user 单元，后台常驻
proto-agent --no-browser 只起服务，不开浏览器（服务器 / 远程端口转发场景）
proto-agent stop|status|restart   复用 common/scripts/server.mjs，语义不变
```

要点：

1. **单实例**：拿 `$XDG_RUNTIME_DIR/proto-agent/instance.lock`；已有实例就 `xdg-open` 指向它的端口，不重复起。
2. **端口**：默认 8091 loopback；被占则 `API_PORT=0` 让内核分（16 §12.7），从 `runtime/listen.json` 取实际端口。
3. **就绪**：轮询 `GET /api/health`（零依赖探针，16 §12.9），别用 `/api/runtime`。
4. **浏览器**：`xdg-open http://127.0.0.1:<port>/`；**没有 `xdg-open` 就打印 URL**，不报错、不阻塞（无头机器 / 容器里照样能用 curl 或端口转发访问）。
5. **退出**：前台模式 `Ctrl-C` 即停；`--service` 模式由 systemd 管。

---

## 七、依赖与前置检查

| 项 | 性质 | 处理 |
|---|---|---|
| `git` | **硬依赖**（Agent 仓库 / fork / 回滚） | 启动器 preflight 检查，缺了给明确指引（`apt install git`），不装作能用 |
| `xdg-open` | 软依赖（`xdg-utils`） | 缺了就打印 URL（§六.4） |
| `soffice` / `pdftotext` | 软依赖（附件文本提取） | 缺了提取降级，安装包不捆绑（16 §12.5） |
| **glibc** | 硬约束 | prebuilt 原生件（`node-pty` / `sharp` / `koffi` / `lzma`）是 **glibc** 构建：**Alpine / musl 跑不了**。文档写明；要支持 musl 得另出一套构建 |
| **架构** | 硬约束 | 捆绑 node 与所有原生件必须**同架构**；x64 先行，arm64 需要 arm64 runner（§九） |
| 显示 | 非依赖 | 纯浏览器，无 X/Wayland 也能跑 |

---

## 八、体积与裁剪

### 8.1 发行版内置 pi-sdk 与随包 dsh

**发行策略**：包里**内置 `pi-sdk` 与一份剪过的 `dsh`**（`vendor/dsh`，约 27MB，见 `common/scripts/vendor-dsh.mjs`）—— 两者都随包发布、装上即可用，用户不需要再装 CLI。其余 runtime（`opencode` / `claude` / `codex`）一律**扫描用户本机的安装**：装了就显示可用、没装就显示不可用，**不弹安装引导**。用户自己装了 `dsh` 的机器仍用他那份（`resolveDshBin` 里外接排在随包前面），两者共存、同一个 provider 名。

**精简包（`--lite`）**：只保留 `pi-sdk` + 随包 `dsh` 两个（见 `profile.ts` 的 `LITE_RUNTIMES`），其余运行时不列——精简包的前提就是用户不用自己装任何 CLI。

> **更新（2026-10-23）**：`dsh` 也走完了同一条路——**平台不再依赖任何 `@deepseek-ai/*` 作为 npm 依赖**（随包那份是 `vendor/dsh` 里的**静态副本**，不进 `package.json`，`npm prune` 不会碰它）。
>
> - `dsh`：**不再用 `dsh-sdk-client`，也不再往 `$DSH_HOME` 写扩展 profile**（`common/dsh-extension/`、`provision-dsh.mjs` 已删）。适配器改为 spawn 用户自己装的 `dsh`：`dsh --profile headless --patch <session.patch.yml> --json [--session-id <id>] -`（任务走 stdin），事件取它自己的换行 JSON 流（步级，不是逐 token）。**平台保留的参数知识只在每会话的 patch 文件里，不在版本相关的代码里**；设计见 [22-外部CLI运行时接入设计](./22-外部CLI运行时接入设计.md) §5。
> - 随之删掉的还有：四处 `DSH_HOME=<dataRoot>/dsh` 赋值与 `resolveDshHome`（现在用用户自己的 `~/.dsh`，否则用户的 dsh 凭证/插件不可见）、设置页那行「DSH 扩展安装日志」、精简包构建脚本里那份 `@deepseek-ai/*` 拷贝白名单。
>
> **更早的一轮更新（2026-10）**：`dsh` 与 `claude` 以前是"平台把 SDK 装进来"，现已改成**驱动用户自己装的主程序**：
>
> - `claude`：**不再使用 `@anthropic-ai/claude-agent-sdk`**。那个包自带 200MB+ 的 Anthropic 原生二进制，许可证是 `© Anthropic, All rights reserved`——平台**不能再分发**它。适配器改成 spawn 用户 PATH 上的 `claude`，读 `--output-format stream-json` 的全事件流。
> - 随之删除：`package.json` 的 `optionalDependencies`（平台已无 optional 运行时依赖）、`optional-deps.ts` 与"把 SDK 装进 `<dataRoot>/runtime/deps`"那整套机制、旧适配器 `adapters/claude-sdk.ts`。`release.mjs` / `package.mjs` 现在只跑 `npm prune --omit=dev`：不在依赖树里的包自己会被清掉，**再也不用按名字维护 keep/prune 名单**。

**懒构造**（`lazy-adapter.ts` 推迟构造）：缺 CLI 时 `healthCheck` 返回 false、UI 显示"不可用"，**绝不会因为少一个 CLI 而起不来**。

> ⚠️ **不要图省事用 `--omit=optional`。** `sharp` / `koffi` / `@mariozechner/clipboard` / `@vscode/ripgrep` 的**平台二进制本身就是 optionalDependencies**（`@img/sharp-win32-x64`、`@koromix/koffi-win32-x64` …），一刀切会把它们一起剪掉。dsh 的插件树里正好有三个插件要它们——`dsh-attachment-local` 用 sharp，`dsh-subprocess-local` / `dsh-sandbox-local` 用 koffi——任一插件 import 失败都会让**整棵插件树**加载失败，而对外只报一句 `no adapter registered for provider "…"`（真因只在 harness 的 stderr 上）。2026-09-23 的 Windows 装机包正是这个症状。

实测（Linux x64，2026-10，本轮瘦身之后）：

| | 值 |
|---|---|
| payload（dist + node_modules + 捆绑 node） | **616MB**（原来 833MB） |
| `node_modules/@deepseek-ai/` | **不在树里**（原来 218MB，其中 `libreoffice-kit-wasm` 一家 146MB） |
| Linux tar.gz | **127.3MB**（原来 200MB） |
| `@anthropic-ai/claude-agent-sdk*` | **不在树里** |

Windows 精简包（NSIS + 系统 Edge，不含 Electron）仍是 **~30MB**。

**启动器默认注册的 runtime** = 平台内置的 `BUILTIN_RUNTIMES`（启动器不再硬编码名单，避免和它漂移；`RUNTIME_PROVIDERS` 可覆盖）：

```text
pi-sdk,opencode,dsh,claude,codex
```

只有 `pi-sdk` 随包发布；其余全是进程式，走"扫描本机 CLI"。用 payload 自带的 node 实测（Linux 这台机器上装了 `claude` 与 `dsh`）：

```text
pi-sdk    healthy=True    ← 内置
dsh       healthy=True    ← 未打包，扫到用户装的 dsh
claude    healthy=True    ← 未打包，扫到用户装的 claude
opencode  healthy=False   ← 本机没装（如实显示，不提示装）
```

**后续可做**（未做）：不捆绑 node（要求用户有 node ≥24）再省一截；Windows 侧的 `claude.cmd` 垫片解析已由平台层 `cliInvocation` 处理。

---

### 8.2 按需接入：把 SDK 装进数据目录（**已完全废弃**）

> **状态（2026-10-23）**：**整节作废，不要照它施工。** claude 与 dsh 的"薄 SDK"两条都不存在了——平台不装任何第三方 Agent SDK：`claude` 直接驱动用户装的 `claude`，`dsh` 直接驱动用户装的 `dsh`（参数走 `--patch`，事件走 `--json`）。见 8.1 的两轮更新与 [22-外部CLI运行时接入设计](./22-外部CLI运行时接入设计.md)。
>
> 下面保留的是当时的决策记录（"按需接入"这个念头以及为什么薄），它现在只能说明**为什么当时会那么想**：那时假定"全事件流只有 SDK 那条路才有"——事后证明 dsh 的 headless `--json` 事件流本来就在，不需要装任何东西。

**为什么薄**（实测）：

| runtime | 用户装了主程序 | 要装什么 | 解包体积 |
|---|---|---|---|
| `dsh` | ✅ `dsh` | `dsh-sdk-client` + `dsh-sdk-protocol` | **160KB** |
| `dsh` | ❌ | 上面 + `@deepseek-ai/dsh` 及整棵树 | ~264MB |
| `claude` | ✅ `claude` | `@anthropic-ai/claude-agent-sdk`（**不带**平台 CLI） | **48MB** |
| `claude` | ❌ | SDK + 平台 CLI | 48 + 224 = 272MB |

两个都是"**SDK 客户端 ↔ 主程序**"的结构，而主程序用户已经有了：

- `HarnessClient` 实际是 `spawn(process.execPath, [dshBin])` —— dsh 是**用 node 跑的 JS 入口**（`~/.nvm/…/bin/dsh` → `@deepseek-ai/dsh/lib/bin.js`，`#!/usr/bin/env node`）。**给了 `dshBin` 就不需要 `@deepseek-ai/dsh`**：客户端运行时**只 import `dsh-sdk-protocol`**（72KB），那个大包只在 `dshBin === undefined` 时才被 `import.meta.resolve` 找一次。
  > 实测：只装 client + protocol（160KB），`dshBin` 指向用户那份 dsh → **握手成功**（harness 回了 `no adapter registered for provider "openai"`——那是"通了、但这个 provider 你没配"，不是连不上）。
- `claude` 同理：SDK 有 `pathToClaudeCodeExecutable`，指向用户的 `claude` 即可，那 224MB 的平台 CLI 不必下。SDK 本体 48MB。
  > **未验**：claude 这条只核到"SDK 能按需装成 48MB + `pathToClaudeCodeExecutable` 是官方支持的可执行文件覆写"，**没有真跑一次 Claude 会话**。

**机制**（设计；dsh 那条已端到端验证，未实现）：

1. **装到哪**：安装目录只读 → 装进**数据目录** `<dataDir>/runtimes/<name>/`。实测 `import(pathToFileURL(…))` 能从任意目录加载，它的传递依赖**就地解析**。
2. **怎么装**：**不用 npm**——发行包只捆了 node、没捆 npm，而且不该让包的 `postinstall` 在用户机上跑。从 registry 下 `<name>-<version>.tgz` → 校验 integrity → `node:zlib` 解 gzip → 用**已有的 `common/engine/storage/tar.ts`** 解包。可校验哈希、不执行任何脚本。
3. **怎么加载**：`loadSdk()` / `loadDshClient()` 先找安装目录、再找**数据目录**；dsh 额外把 `dshBin` 指向 `platform.resolveExecutable("dsh")` 找到的那份。
4. **版本钉死**：从 `package.json` 的 `optionalDependencies` 取版本，装同一个。
5. **装完即时生效**：适配器本来就是懒加载、每次从磁盘读 → **不用重启**，重跑一次 `healthCheck` 即可。
6. **UI / API**：卡片「检测到 DSH，接入以启用全事件流」→ `POST /api/runtimes/:id/activate`。

**降级**：没网、装失败、或用户根本没装主程序 → 退回 `*-headless`（也就是今天的行为）。**所以接入是纯增益，不会把现状弄差。**

---

## 九、构建与 CI

**必须在 Linux 上打**（原生模块 + claude SDK 平台二进制逐平台不可互换，16 §13.1）。现有 `.github/workflows/release.yml` 只有 windows job，需要补一个 linux job：

```text
ubuntu-latest
  setup-node(24) → npm ci → npm --prefix common/ui ci
  → npm run build
  → 起服务冒烟（同 ci.yml 的单端口矩阵）
  → 下载捆绑 node + 校验 checksum（供应链，16 §13.4）
  → node common/scripts/package.mjs --out payload   # 已有
  → 组装 bin/proto-agent + node/（新增）
  → 打 tarball + 生成 .sha256（新增）
  → dpkg-deb 打 .deb（新增）
  → 上传 artifact
```

- **arm64**：需要 arm64 runner（或 QEMU），后置；先只发 x64。
- 版本号取 `package.json` 的 `version`，与 Windows 产物同源，**与应用自身更新一致**——和 Agent 资产（Git 管理）的更新是两回事（16 §13.3）。

---

## 十、升级与卸载

- **升级**：换安装目录（tarball 改软链 / deb 覆盖安装）。数据目录、`PROTO_AGENT_HOME`、XDG 落点全不动。
- **卸载**：删安装目录 + 桌面项 + systemd 单元（deb 的 `prerm`/`postrm`）。**数据目录保留**，并在输出里打印它的路径，让用户知道 Agent 还在哪。
- **首次启动迁移**：`prepareDataDir()` 把检出里的 `agents/` `runtime/` adopt 过来（**复制、不删原件**），并把 `meta-agent/` 种子铺进数据目录——已有实现，Linux 发行时行为不变。

---

## 十一、测试与验收

**tarball 冒烟（干净目录里，不带任何本机状态）**

```text
tar -xzf … → PROTO_AGENT_HOME=<tmp> bin/proto-agent --no-browser
  GET /            → 200 HTML
  GET /assets/<hash> → 200
  GET /api/runtime → 200 JSON
  GET /api/nope    → 404 JSON
  bin/proto-agent stop  → 无残留进程（看门狗与后端都已退，且不再被拉起）
  kill -9 后端进程      → 看门狗自动拉起（16 §12.13）
```

**XDG 与前置**

- 数据目录确实落在 `$XDG_DATA_HOME/proto-agent`；pid/锁落在 `$XDG_RUNTIME_DIR/proto-agent`。
- 无 `xdg-open` 时：服务照起，URL 打印出来（用一个把 `PATH` 剥干净的 shell 断言）。
- 无 `git` 时：preflight 给明确错误，**不是**运行到 fork 才炸。
- 单实例：连开两次，第二次不开新服务、只打开浏览器。

**systemd（deb）**

- `proto-agent --service` 后 `systemctl --user status proto-agent` 为 active；`stop` 后退出；`disable` 后不再自启。
- 登出再登录：服务随 `default.target` 起来。

**多架构**：x64 上验；arm64 只有 runner 就位后才能验。

---

## 十二、明确不做

- **Flatpak / Snap**：沙箱与应用本性冲突——平台要**起任意子进程**（各 runtime）并**写用户的 Agent 工作区**，而 dsh 自己还要套一层 `bwrap`/`landlock` 沙箱；再叠一层发行沙箱，表现为"时好时坏的权限问题"，排查成本远大于收益。
- **图形安装器**：tarball 解压即用、deb 走 `apt`，不需要。
- **把后端塞进 Electron**：Linux 上根本不引入 Electron（16 §7.3）。
- **为每个发行版各发一套**：tarball 已覆盖全部 glibc 发行版；deb 是给 Debian 系的便利，不是分支。
- **不给 musl 出预编译**：当前不承诺 Alpine。

---

## 十三、实施步骤

| 期 | 内容 | 可独立验收 |
|---|---|---|
| **1** | 启动器 `bin/proto-agent`（起服务 / 就绪 / `xdg-open` / 单实例）；pid+日志迁到 XDG（`$XDG_RUNTIME_DIR` / `$XDG_STATE_HOME`） | tarball 解压即用；`--no-browser` 在无 xdg-open 环境也可用 |
| **2** | 捆绑 node（下载 + checksum）+ `package.mjs` 扩展成"组装成发行目录 + 打 tarball + sha256" | 产出的 tarball 在干净目录冒烟全绿 |
| **3** | `.deb`（文件清单 + `.desktop` + systemd user unit + preflight 提示） | `apt install` 后菜单能搜到、`--service` 能起 |
| **4** | Linux release job 进 CI；arm64 runner | tag 一把出 x64 产物 |
| **5** | AppImage（可选） | 双击即用 |

**已有可复用**：`common/scripts/package.mjs`（payload 组装）、`common/scripts/server.mjs`（启停）、`dataHome()`、单端口同源、`/api/health`、`PROTO_AGENT_LISTENING` + `listen.json`。**真正的新增只有三块**：启动器、XDG 化、发行包组装（tar/deb）。

---

## 十四、一句话

```text
一份 payload（与 Windows/macOS 同一份代码）
  + 捆绑 node（ABI 绑定）
  + 一个启动器（起服务 + xdg-open + 单实例）
  + （可选）systemd user 服务 + .desktop 菜单项
  = Linux 用户免 root、解压即用，浏览器里看到的是同一个 UI
```

数据在 XDG 数据目录、pid 在 XDG 运行时目录、日志在 XDG state 目录——**安装目录只读，用户资产不动**。
