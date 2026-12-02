// macOS 精简包启动器：起后端 → 等端口 → 用系统 WebKit（WKWebView）开窗。
//
// 为什么不用 Electron：Electron 自带 Chromium 316MB（mac 的 dmg 因此 179MB）。macOS 有系统
// WebKit（Safari 内核），WKWebView 就是它——内核体积 0，这是 Windows 精简包用系统 Edge 的
// 同一件事（见 common/desktop/lite/README.md）。
//
// 它只做五件事（都写日志到 <数据目录>/launcher.log，出问题先看那个文件）：
//   1. 起后端：<Resources>/app/node/node <Resources>/app/dist/common/server/main.js（API_PORT=0，
//      端口由后端写进 <数据目录>/runtime/listen.json —— 不靠猜端口，也不靠扫端口）；
//   2. 等端口起来了再开窗，避免白屏；
//   3. 关窗 = 隐藏（Agent 继续在后台跑），真要退出走菜单栏图标或 ⌘Q；
//   4. 当后端的监督者：后端自己重启时只会退出（PROTO_AGENT_SUPERVISED=1，见 common/server/restart.ts），
//      由本壳重新拉起（退避策略与 common/server/watchdog.ts 同口径）；
//   5. 单实例：第二个启动器不再起第二份后端，提示后用已在跑的那个。
//
// 与已退役的 Electron 壳的差别，全是**刻意**的：
//   - 没有 preload 桥：界面是后端端口上的普通网页，升级面板走 /api/desktop/update（HTTP 同源）。
//     所以这里不注入 window.protoAgentDesktop，但**设** PROTO_AGENT_DESKTOP（界面的「升级」段据此出现）。
//   - 升级换包不由本壳做：后端写 `update.requested` 纸条 → 本壳退出 → 助手脚本换包 → 重开新版
//     （见 docs/详细设计/24 §3.1 的不变量 I6）。
//   - 数据目录与旧的全量包**共用** `~/Library/Application Support/ProtoAgent`（platforms/macos/os.ts
//     同一处），换包不换数据。
import Cocoa
import WebKit

// MARK: - 固定路径

/// 产品名：菜单栏、窗口标题、「关于」框都取它。与旧的全量包一致（换壳不换名字）。
let PRODUCT = "Proto Agent"

/// `<App>.app/Contents/Resources`：本壳自己带的东西（图标、托盘图）。
let RESOURCES = Bundle.main.bundlePath + "/Contents/Resources"
/// payload 根：`node/`、`dist/`、`common/ui/dist/`、`node_modules/`、`meta-agent/` 都在它下面。
let PAYLOAD = RESOURCES + "/app"
/// 数据目录：与旧的全量包、平台安装态默认数据目录是**同一个**（见 platforms/macos/os.ts）。
let DATA_DIR = NSHomeDirectory() + "/Library/Application Support/ProtoAgent"
let LOG_PATH = DATA_DIR + "/launcher.log"
let BACKEND_LOG = DATA_DIR + "/backend.log"
let LISTEN_FILE = DATA_DIR + "/runtime/listen.json"
/// 升级纸条：后端点「安装」后写它，本壳读到就退出，剩下的交给应用之外的助手脚本。
let UPDATE_REQUEST_FILE = DATA_DIR + "/update.requested"
/// 后端默认源（端口 0 = 让系统分配）。固定端口会在「另一个实例还活着」时硬失败。
let BACKEND_HOST = "127.0.0.1"

// MARK: - 小工具

let fm = FileManager.default

func log(_ message: String) {
    let stamp = ISO8601DateFormatter().string(from: Date())
    let line = "[\(stamp)] \(message)\n"
    guard let data = line.data(using: .utf8) else { return }
    if let handle = FileHandle(forWritingAtPath: LOG_PATH) {
        handle.seekToEndOfFile()
        handle.write(data)
        try? handle.close()
    } else {
        try? data.write(to: URL(fileURLWithPath: LOG_PATH))
    }
}

func rotate(_ path: String, limit: Int = 4 * 1024 * 1024) {
    guard let size = (try? fm.attributesOfItem(atPath: path)[.size]) as? Int, size > limit else { return }
    try? fm.removeItem(atPath: path + ".1")
    try? fm.moveItem(atPath: path, toPath: path + ".1")
}

/// 单实例锁：拿到 fd 就一直持有到进程退出（内核负责在退出时释放，留不下脏锁）。
func acquireSingleInstanceLock() -> Bool {
    let path = DATA_DIR + "/launcher.lock"
    if !fm.fileExists(atPath: path) {
        fm.createFile(atPath: path, contents: nil)
    }
    let fd = open(path, O_CREAT | O_RDWR, 0o644)
    guard fd >= 0 else {
        // 打不开锁文件不该拦住用户用产品（宁可多起一份，也不让应用假装"已在运行"）。
        log("打不开单实例锁 \(path)（errno \(errno)），本实例不做单实例判定")
        return true
    }
    // **锁不能被后端继承**：子进程（后端 node）白拿着这个 fd 的话，壳崩了/被强杀之后那个孤儿后端
    // 会一直替死掉的壳"占位"，用户再打开就只得到一句「已经在运行」——实测过（2026-10-23 真机）。
    _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
    if flock(fd, LOCK_EX | LOCK_NB) == 0 { return true }
    close(fd)
    return false
}

// MARK: - 壳

final class Launcher: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var webView: WKWebView?
    private var placeholder: NSView?
    private var statusItem: NSStatusItem?
    private var backend: Process?
    private var port: Int?
    private var quitting = false
    private var restartAttempt = 0
    private var restartTimer: DispatchSourceTimer?
    private var updateWatcher: DispatchSourceTimer?

    // MARK: 生命周期

    func applicationDidFinishLaunching(_ notification: Notification) {
        try? fm.createDirectory(atPath: DATA_DIR, withIntermediateDirectories: true)
        log("--- 启动 pid=\(ProcessInfo.processInfo.processIdentifier) payload=\(PAYLOAD)")

        buildMenu()
        buildStatusItem()
        buildWindow()
        showStartupPlaceholder("正在启动 \(PRODUCT)…")
        // 上次没走完的升级纸条先清掉：新装好的应用绝不能一启动就被一张旧纸条弄死。
        clearStaleUpdateRequest()
        startUpdateWatcher()
        startBackend()
    }

    /// 关掉窗口后点 Dock 图标：把窗口叫回来（不重启后端，也不重载页面）。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    /// 关窗不退：Agent 与定时任务在后台继续跑，要退走菜单栏「退出」或 ⌘Q。
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true
        restartTimer?.cancel()
        restartTimer = nil
        log("退出：停止后端")
        stopBackend()
        return .terminateNow
    }

    // MARK: 菜单 / 托盘

    private func buildMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        appMenu.addItem(withTitle: "关于 \(PRODUCT)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 \(PRODUCT)", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h").keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 \(PRODUCT)", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        // 编辑菜单是**功能**，不是装饰：界面里 API Key / 智能体名称都是真输入框，
        // 没有这几项 ⌘C/⌘V/⌘A 在 WKWebView 里走不通（键位由菜单项给出 responder 链的入口）。
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenuItem.submenu = editMenu
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "显示")
        viewMenuItem.submenu = viewMenu
        viewMenu.addItem(withTitle: "重新载入", action: #selector(reloadPage), keyEquivalent: "r").target = self
        viewMenu.addItem(withTitle: "打开数据目录", action: #selector(openDataDir), keyEquivalent: "").target = self
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "进入全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f").keyEquivalentModifierMask = [.command, .control]

        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "窗口")
        windowMenuItem.submenu = windowMenu
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = windowMenu

        NSApp.mainMenu = mainMenu
    }

    private func buildStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            // 产品定稿：菜单栏用**彩色主图**（与 App 图标同一张），不用单色剪影。
            // isTemplate 必须显式置 false：默认模板图上色，系统只按 alpha 通道把图染成黑/白，
            // 颜色会被整份丢弃——不改这一行，换图也看不出任何区别。
            // @2x 由 AppKit 按文件名约定自动匹配（trayColor@2x.png），不用手动加载。
            if let image = NSImage(contentsOfFile: RESOURCES + "/trayColor.png") {
                image.isTemplate = false  // 彩色：浅色/深色菜单栏都保留原色
                image.size = NSSize(width: 18, height: 18)
                button.image = image
            } else if let image = NSImage(contentsOfFile: RESOURCES + "/trayTemplate.png") {
                // 回退：彩色图缺失时退回单色模板图（系统自动配色），至少不会空着。
                image.isTemplate = true
                image.size = NSSize(width: 18, height: 18)
                button.image = image
            } else {
                button.title = "PA"
            }
            button.toolTip = PRODUCT
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "打开主窗口", action: #selector(showWindow), keyEquivalent: "").target = self
        menu.addItem(withTitle: "打开数据目录", action: #selector(openDataDir), keyEquivalent: "").target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 \(PRODUCT)", action: #selector(quitApp), keyEquivalent: "q").target = self
        item.menu = menu
        statusItem = item
    }

    @objc private func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func openDataDir() {
        NSWorkspace.shared.open(URL(fileURLWithPath: DATA_DIR))
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    // MARK: 升级（纸条通道）

    /// 启动时把升级纸条当垃圾清掉：纸条只对「那一刻活着的那个壳」有意义。
    private func clearStaleUpdateRequest() {
        guard fm.fileExists(atPath: UPDATE_REQUEST_FILE) else { return }
        try? fm.removeItem(atPath: UPDATE_REQUEST_FILE)
        log("清掉上次遗留的升级请求：\(UPDATE_REQUEST_FILE)")
    }

    /// 后端写纸条 → 本壳退出 → 助手脚本换包 → 新版自启。1 秒轮询就够：这不是热路径。
    private func startUpdateWatcher() {
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in self?.checkUpdateRequest() }
        timer.resume()
        updateWatcher = timer
    }

    private func checkUpdateRequest() {
        if quitting { return }
        guard let data = fm.contents(atPath: UPDATE_REQUEST_FILE) else { return }
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let version = object?["version"] as? String ?? "新版本"
        log("收到升级请求 \(version)：退出应用，交给升级助手换包")
        quitting = true
        try? fm.removeItem(atPath: UPDATE_REQUEST_FILE)
        restartTimer?.cancel()
        restartTimer = nil
        updateWatcher?.cancel()
        updateWatcher = nil
        stopBackend()
        NSApp.terminate(nil)
    }

    @objc private func reloadPage() {
        if let port = port {
            webView?.load(URLRequest(url: URL(string: "http://\(BACKEND_HOST):\(port)/")!))
        } else {
            showStartupPlaceholder("正在启动 \(PRODUCT)…")
            startBackend()
        }
    }

    // MARK: 窗口

    private func buildWindow() {
        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = PRODUCT
        window.minSize = NSSize(width: 960, height: 640)
        window.delegate = self
        window.isReleasedWhenClosed = false
        // 记住用户调过的窗口大小/位置；第一次打开才居中。
        if !window.setFrameUsingName("ProtoAgentMain") {
            window.center()
        }
        window.setFrameAutosaveName("ProtoAgentMain")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// 后端起来之前的过渡界面：一句话 + 转圈，而不是一块白屏。
    private func showStartupPlaceholder(_ text: String) {
        if let existing = placeholder {
            existing.removeFromSuperview()
        }
        let container = NSView(frame: window.contentView?.bounds ?? NSRect(x: 0, y: 0, width: 1280, height: 860))
        container.autoresizingMask = [.width, .height]

        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.isIndeterminate = true
        spinner.controlSize = .regular
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.startAnimation(nil)

        let label = NSTextField(labelWithString: text)
        label.font = NSFont.systemFont(ofSize: 14)
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false

        container.addSubview(spinner)
        container.addSubview(label)
        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: container.centerYAnchor, constant: -12),
            label.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            label.topAnchor.constraint(equalTo: spinner.bottomAnchor, constant: 12),
        ])

        window.contentView = container
        placeholder = container
    }

    /// 后端端口就绪：把占位界面换成真正的网页。
    ///
    /// **占位视图是 `window.contentView` 本身**（见 `showStartupPlaceholder`），所以这里只能
    /// 「换成网页当内容视图」，绝不能先把网页塞进占位视图、再把占位视图 `removeFromSuperview()`——
    /// 后者会把整个内容视图连同里面的网页一起从窗口的视图层里摘掉，窗口剩下纯白（实测：白屏）。
    private func loadApp(port: Int) {
        self.port = port
        let url = URL(string: "http://\(BACKEND_HOST):\(port)/")!
        let view: WKWebView
        if let existing = webView {
            view = existing
        } else {
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .default()
            let created = WKWebView(frame: .zero, configuration: configuration)
            created.autoresizingMask = [.width, .height]
            created.navigationDelegate = self
            created.uiDelegate = self
            webView = created
            view = created
        }
        placeholder?.removeFromSuperview()
        placeholder = nil
        // 当内容视图：AppKit 会把它放进窗口的视图层并按内容区尺寸摆好（重设内容视图时旧的那份自动退役）。
        window.contentView = view
        log("加载界面 \(url.absoluteString)")
        view.load(URLRequest(url: url))
    }

    private func alert(_ title: String, _ detail: String) {
        let box = NSAlert()
        box.messageText = title
        box.informativeText = detail
        box.alertStyle = .warning
        box.addButton(withTitle: "好")
        box.runModal()
    }

    // MARK: 后端

    private func startBackend() {
        let nodeBin = PAYLOAD + "/node/node"
        let entry = PAYLOAD + "/dist/common/server/main.js"
        guard fm.isExecutableFile(atPath: nodeBin) else {
            log("缺少 node：\(nodeBin)")
            alert("\(PRODUCT) 装坏了", "包里缺少后端运行时：\n\(nodeBin)\n\n请重新安装。")
            return
        }
        guard fm.fileExists(atPath: entry) else {
            log("缺少后端入口：\(entry)")
            alert("\(PRODUCT) 装坏了", "包里缺少后端程序：\n\(entry)\n\n请重新安装。")
            return
        }

        // 上一次运行留下的 listen.json 必须删掉：它指向**上一次**的端口（API_PORT=0 每次都不同），
        // 留着会让等待逻辑立刻返回一个没人监听的端口 —— 白屏。
        try? fm.removeItem(atPath: LISTEN_FILE)
        rotate(BACKEND_LOG)
        if !fm.fileExists(atPath: BACKEND_LOG) {
            fm.createFile(atPath: BACKEND_LOG, contents: nil)
        }
        let handle = FileHandle(forWritingAtPath: BACKEND_LOG)
        handle?.seekToEndOfFile()

        var env = ProcessInfo.processInfo.environment
        env["PROTO_AGENT_HOME"] = DATA_DIR
        env["API_PORT"] = "0"
        env["UI_DIST_DIR"] = PAYLOAD + "/common/ui/dist"
        // 「后端自重启时只退出，由壳拉起来」（common/server/restart.ts）。
        env["PROTO_AGENT_SUPERVISED"] = "1"
        // 桌面安装版标记：界面据此出现「升级」段，后端注册 /api/desktop/update*。
        env["PROTO_AGENT_DESKTOP"] = "1"
        // 精简包标记：包自己带着答案（payload 根有 LITE 就是），不靠构建脚本记参数。
        if fm.fileExists(atPath: PAYLOAD + "/LITE") {
            env["PROTO_AGENT_LITE"] = "1"
        }
        // Finder 启动的应用 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，用户装的 claude / git / node
        // 常常在 homebrew 或 ~/.local/bin 里。补到最前面，别让「接入外部 CLI」在桌面版里找不到命令。
        let extra = [
            NSHomeDirectory() + "/.local/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            NSHomeDirectory() + "/.npm-global/bin",
        ].joined(separator: ":")
        env["PATH"] = extra + (env["PATH"].map { ":" + $0 } ?? "")

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodeBin)
        process.arguments = [entry]
        process.environment = env
        process.standardOutput = handle
        process.standardError = handle
        process.terminationHandler = { [weak self] finished in
            DispatchQueue.main.async {
                self?.backendExited(status: finished.terminationStatus)
            }
        }

        do {
            try process.run()
        } catch {
            log("后端起不来：\(error.localizedDescription)")
            alert("\(PRODUCT) 起不来", "后端启动失败：\n\(error.localizedDescription)\n\n日志：\(BACKEND_LOG)")
            return
        }
        backend = process
        log("后端已启动 pid=\(process.processIdentifier)")
        waitForPort(deadline: Date().addingTimeInterval(60))
    }

    private func waitForPort(deadline: Date) {
        if quitting { return }
        if let data = fm.contents(atPath: LISTEN_FILE),
           let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let ready = object["port"] as? Int, ready > 0 {
            restartAttempt = 0
            log("后端监听端口 \(ready)")
            loadApp(port: ready)
            return
        }
        if Date() > deadline {
            log("等后端端口超时（60s），看 \(BACKEND_LOG)")
            alert(
                "\(PRODUCT) 起不来",
                "后端 60 秒内没有就绪。\n\n启动日志：\(LOG_PATH)\n后端日志：\(BACKEND_LOG)"
            )
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            self?.waitForPort(deadline: deadline)
        }
    }

    private func backendExited(status: Int32) {
        backend = nil
        if quitting { return }
        restartAttempt += 1
        let delay = min(pow(2.0, Double(restartAttempt - 1)), 10.0)
        log("后端退出（status \(status)），\(delay) 秒后重启（第 \(restartAttempt) 次）")
        restartTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + delay)
        timer.setEventHandler { [weak self] in
            self?.restartTimer = nil
            self?.startBackend()
        }
        timer.resume()
        restartTimer = timer
    }

    private func stopBackend() {
        guard let process = backend, process.isRunning else { return }
        process.terminate()  // SIGTERM：后端会收尾（关 HTTP、落盘）
        let deadline = Date().addingTimeInterval(3)
        while process.isRunning && Date() < deadline {
            usleep(100_000)
        }
        if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
            log("后端 3 秒内没退，已强杀")
        }
        backend = nil
    }

    // MARK: 窗口代理

    /// 关窗 = 隐藏（Agent 还在跑）。真正退出走菜单栏 / ⌘Q。
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    // MARK: 网页代理

    /// 外链走系统浏览器：应用窗口里不该出现「回不去」的页面。
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.allow)
            return
        }
        let host = url.host ?? ""
        if scheme == "http" || scheme == "https" {
            if host == BACKEND_HOST || host == "localhost" {
                decisionHandler(.allow)
            } else {
                NSWorkspace.shared.open(url)
                decisionHandler(.cancel)
            }
            return
        }
        if scheme == "about" || scheme == "blob" || scheme == "data" || scheme == "file" {
            decisionHandler(.allow)
            return
        }
        // mailto / tel 之类：交给系统。
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    /// `target=_blank` 或 `window.open`：同上，交给系统浏览器。
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    /// 加载失败：多半是后端刚好在自重启。给一次自动重试，别直接甩红字。
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled { return }
        log("界面加载失败：\(error.localizedDescription)")
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self, let port = self.port, !self.quitting else { return }
            webView.load(URLRequest(url: URL(string: "http://\(BACKEND_HOST):\(port)/")!))
        }
    }
}

// MARK: - 入口

let app = NSApplication.shared
let launcher = Launcher()
app.delegate = launcher
app.setActivationPolicy(.regular)

// 锁文件所在的数据目录必须先建出来：不建的话 `open()` 失败会走下面的 fail-open，
// 单实例就形同虚设（实测：两个实例各起了一份后端，一个应用两份数据）。
try? fm.createDirectory(atPath: DATA_DIR, withIntermediateDirectories: true)
if !acquireSingleInstanceLock() {
    log("已有实例在跑，本实例退出")
    let box = NSAlert()
    box.messageText = "\(PRODUCT) 已经在运行"
    box.informativeText = "请从程序坞或菜单栏图标打开它的窗口。"
    box.addButton(withTitle: "好")
    box.runModal()
    exit(0)
}

app.run()
