// Proto Agent 窗口壳（WebView2）
//
// 为什么不用系统 Edge 的 `--app=` 了：那个窗口的生命周期在 Edge 手里——用户点 ✗ 就是浏览器进程退出，
// 再点托盘等于开一个新窗口、整页从零加载（实测 3 秒上下）。WebView2 的窗口是**我们自己**的 Form，
// 关窗只是 Hide()，进程和 WebView 都还在，点托盘是 Show() + Activate()，毫秒级。
//
// 分工没变，只是换了个宿主：
//   · 本文件（ProtoAgentShell.exe）= 窗口 + 托盘 + 单实例 + 生命周期；
//   · launcher.js（node.exe）      = 起后端、监督重启、退出纸条、升级换文件时让位。
// 两者用 PROTO_AGENT_SHELL=1 划开：launcher 看到它就不再自己开 Edge 窗口、不再起 PowerShell 托盘。
//
// 依赖只有系统自带的东西：.NET Framework 4.8（Win10 1809+ 都带）+ WebView2 运行时（随 Edge 分发）。
// 极简/精简系统上没有 WebView2 时不让用户卡死在白屏：直接回退到老的 Edge `--app=` 窗口（见 FallbackToLegacy）。
//
// **注意语法版本**：本文件由系统自带的 csc.exe（C:\Windows\Microsoft.NET\Framework64\v4.0.30319）编译，
// 那是个 C# 5 编译器。所以不能用字符串插值、`?.`、`nameof`、表达式体成员这些 6.0+ 的写法。

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Paths
{
    // 与 launcher.js / 后端三处必须是同一个数据目录，否则"纸条"互相看不见。
    public static readonly string DataDir = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ProtoAgent");
    public static readonly string OpenFile = Path.Combine(DataDir, "window.requested");
    public static readonly string QuitFile = Path.Combine(DataDir, "quit.requested");

    public static string AppDir { get { return AppDomain.CurrentDomain.BaseDirectory; } }

    public static void EnsureDataDir()
    {
        try { Directory.CreateDirectory(DataDir); } catch { }
    }

    public static void Write(string path, string text)
    {
        try { EnsureDataDir(); File.WriteAllText(path, text); } catch { }
    }

    public static void Delete(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }
}

internal static class Native
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    /** 不声明 DPI 感知的话，WinForms 窗口在 125%/150% 缩放下会被系统位图拉伸，整页发虚。 */
    public static void ApplyDpiAwareness()
    {
        try { SetProcessDPIAware(); } catch { }
    }
}

internal static class Program
{
    private const string InstanceMutexName = "Local\\ProtoAgentShell";
    private static Mutex instanceMutex;

    [STAThread]
    private static void Main()
    {
        Native.ApplyDpiAwareness();
        Paths.EnsureDataDir();

        bool created;
        instanceMutex = new Mutex(true, InstanceMutexName, out created);
        if (!created && !TakeOverQuittingInstance(instanceMutex))
        {
            // 在跑的那个实例已经把「打开」请求收走了（窗口已到前台）：这次启动到此为止。
            return;
        }

        // 上次运行留下的纸条不能当成本次的请求：留着的话进程刚起来就被"叫开窗"或"要求退出"。
        Paths.Delete(Paths.OpenFile);
        Paths.Delete(Paths.QuitFile);

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new ShellForm());

        // 走到这里说明窗口已经关了（用户选了退出）：把后端收干净再让进程走。
        ShellForm.CleanupBackend();
    }

    /**
     * 已有实例在跑时该做什么。
     *
     * 正常情况：把「打开」纸条丢给它，它把窗口叫到前面，本次启动静默退出。
     * 但它**可能正在退出**——托盘「退出」之后，壳要等 launcher 把后端收干净才真正退出（实测几秒），
     * 这段时间互斥量还在它手里。只丢纸条就走，用户看到的是「点了图标没反应，得再点一次」；
     * 纸条也没人读（它的监听已经随窗口一起 dispose 了）。所以这里要看它到底接没接：
     * 没反应就等它把互斥量让出来，由这次启动接手。
     *
     * 返回值：true = 由本次启动继续起界面；false = 已有实例已响应，本次启动什么都不用做。
     */
    private static bool TakeOverQuittingInstance(Mutex mutex)
    {
        // 走纸条而不是窗口消息，是因为 launcher.js 的单实例逻辑也认这张纸条，两处只有一套协议。
        Paths.Write(Paths.OpenFile, "open");

        DateTime deadline = DateTime.UtcNow.AddMilliseconds(2000);
        while (DateTime.UtcNow < deadline)
        {
            // 纸条被收走了 = 它在跑且已经收到「打开」请求：别再起第二份界面。
            if (!File.Exists(Paths.OpenFile)) return false;
            try
            {
                // 它在退出：进程一退，互斥量就归我们（正常释放，或被系统废弃）。
                if (mutex.WaitOne(150)) return true;
            }
            catch (AbandonedMutexException)
            {
                // 上一个实例是退出而不是正常释放互斥量：所有权已经归本次启动。
                return true;
            }
        }

        // 2 秒没动静：它可能卡在收尾里（要等 launcher 退后端，最长 6 秒），也可能是个卡死的界面。
        // 这时就等它让出互斥量——真的拿到了才接手，拿不到就老实退出，不抢一个还活着的实例。
        try
        {
            if (mutex.WaitOne(15000)) return true;
        }
        catch (AbandonedMutexException)
        {
            return true;
        }
        return false;
    }

    /** 进程不在就直接杀，留着的话下一步的 taskkill 会报"找不到进程"并打断整条链。 */
    internal static void KillTree(int pid)
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process.Start(psi);
        }
        catch { }
    }

    /**
     * 把「可执行文件在这个目录下」的进程全部收掉，返回收了几个。
     *
     * 只认路径不认进程名：用户机器上可能有他自己跑的 node.exe（他跑的项目），按名字杀会误伤；
     * 而装在我们目录里的，不管叫 node.exe、老版本的 PowerShell 启动器还是别的，都是我们自己的。
     */
    internal static int KillUnder(string dir)
    {
        string prefix;
        try { prefix = Path.GetFullPath(dir).TrimEnd('\\') + "\\"; }
        catch { return 0; }
        Process[] all;
        try { all = Process.GetProcesses(); }
        catch { return 0; }
        int self = Process.GetCurrentProcess().Id;
        int killed = 0;
        foreach (Process process in all)
        {
            try
            {
                if (process.Id == self) continue;
                ProcessModule module = process.MainModule;   // 取不到（受保护/异位数）就跳过
                if (module == null) continue;
                string file = module.FileName;
                if (string.IsNullOrEmpty(file)) continue;
                if (!file.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
                KillTree(process.Id);
                killed += 1;
            }
            catch { }
            finally { try { process.Dispose(); } catch { } }
        }
        return killed;
    }
}

internal sealed class ShellForm : Form
{
    private readonly WebView2 view = new WebView2();
    private readonly Label splash = new Label();
    private readonly NotifyIcon tray = new NotifyIcon();
    private readonly string baseUrl;

    private static Process launcherProcess;

    private FileSystemWatcher watcher;
    private bool quitting;
    private int restartAttempts;

    public ShellForm()
    {
        string portText = Environment.GetEnvironmentVariable("PORT");
        int port = 8699;
        if (!string.IsNullOrEmpty(portText))
        {
            int parsed;
            if (int.TryParse(portText, out parsed) && parsed > 0) port = parsed;
        }
        baseUrl = "http://127.0.0.1:" + port;

        Text = "Proto Agent";
        Width = 1280;
        Height = 800;
        MinimumSize = new Size(960, 640);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.White;
        Icon = LoadAppIcon();

        splash.Dock = DockStyle.Fill;
        splash.TextAlign = ContentAlignment.MiddleCenter;
        splash.Font = new Font("Microsoft YaHei UI", 12F);
        splash.ForeColor = Color.FromArgb(90, 90, 90);
        splash.Text = "正在启动 Proto Agent…";
        Controls.Add(splash);

        // 后加的在上层：view 铺满但先藏着，等后端就绪再翻到前面，避免用户看白屏。
        view.Dock = DockStyle.Fill;
        view.Visible = false;
        Controls.Add(view);

        SetupTray();
        SetupWatcher();
    }

    // ------------------------------------------------------------ 托盘

    private static Icon LoadAppIcon()
    {
        try
        {
            string path = Path.Combine(Paths.AppDir, "icon.ico");
            if (File.Exists(path)) return new Icon(path);
        }
        catch { }
        return SystemIcons.Application;
    }

    private void SetupTray()
    {
        tray.Icon = LoadAppIcon();
        tray.Text = "Proto Agent";
        // 左键单击就是"打开主界面"（Windows 托盘惯例：单击是默认动作，右键才弹菜单）。
        // 双击会先发两次 MouseClick，所以不再单独挂 DoubleClick —— 挂了就会连开两次。
        tray.MouseClick += OnTrayClick;
        ContextMenuStrip menu = new ContextMenuStrip();
        menu.Items.Add("打开主界面", null, OnMenuOpen);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出", null, OnMenuQuit);
        tray.ContextMenuStrip = menu;
        tray.Visible = true;
    }

    private void OnTrayClick(object sender, MouseEventArgs e)
    {
        if (e.Button == MouseButtons.Left) ShowFromTray();
    }

    private void OnMenuOpen(object sender, EventArgs e)
    {
        ShowFromTray();
    }

    private void OnMenuQuit(object sender, EventArgs e)
    {
        Quit();
    }

    private void ShowFromTray()
    {
        if (InvokeRequired) { try { BeginInvoke(new Action(ShowFromTray)); } catch { } return; }
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        // 前台激活在 Windows 上有防盗限制（别的程序正在前台时会只闪任务栏）。
        // TopMost 抖一下是最省事的绕过办法，且不会真的把窗口置顶留下来。
        TopMost = true;
        TopMost = false;
        BringToFront();
    }

    // ------------------------------------------------------------ 关窗 = 收进托盘

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!quitting && e.CloseReason == CloseReason.UserClosing)
        {
            // 关窗只是藏起来：Agent、定时任务、正在跑的回合都还在后台，退出走托盘菜单。
            // 这里**不弹任何提示**：关窗是用户的正常动作，再弹一个「还在后台运行」的气泡
            // 就是在关掉之后追着用户说话（用户 2026-11-06 要求去掉）。
            e.Cancel = true;
            Hide();
            return;
        }
        base.OnFormClosing(e);
    }

    // ------------------------------------------------------------ 启动

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        StartLauncher();
        try
        {
            await InitWebViewAsync();
        }
        catch (Exception error)
        {
            if (LooksLikeMissingRuntime(error))
            {
                FallbackToLegacy(error);
                return;
            }
            ShowFatal("界面内核初始化失败：" + error.Message);
            return;
        }

        // 后端要跑完迁移、装依赖、起 HTTP，冷启动实测几秒到几十秒（首次最久）。
        bool ready = await WaitBackendAsync(baseUrl + "/api/health", 90000);
        if (!ready)
        {
            ShowFatal("后端在 90 秒内没有起来。\n\n原因见 " + Path.Combine(Paths.DataDir, "launcher.log"));
            return;
        }

        splash.Visible = false;
        view.Visible = true;
        view.CoreWebView2.Navigate(baseUrl);
    }

    private async Task InitWebViewAsync()
    {
        string userData = Path.Combine(Paths.DataDir, "shell-webview");
        Directory.CreateDirectory(userData);

        // --no-proxy-server：界面只加载 127.0.0.1，走系统代理纯属给回环添乱
        // （用户开着代理软件时，有的会把 localhost 也送进代理，表现是永远白屏）。
        CoreWebView2EnvironmentOptions options = new CoreWebView2EnvironmentOptions(
            "--no-proxy-server --disable-features=Translate,TranslateUI,msTranslate --disable-background-networking");
        CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(null, userData, options);
        await view.EnsureCoreWebView2Async(environment);

        CoreWebView2 core = view.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.NewWindowRequested += OnNewWindowRequested;
        core.ProcessFailed += OnProcessFailed;
    }

    private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        // 页面里的外链（文档、官网）交给系统浏览器：在壳里开第二个窗口没有地址栏也没有前进后退。
        e.Handled = true;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(e.Uri);
            psi.UseShellExecute = true;
            Process.Start(psi);
        }
        catch { }
    }

    private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
    {
        // 渲染/浏览器进程崩了：页面会变成一片空白。先尝试重载，重载也不行就让用户知道。
        Debug.WriteLine("WebView2 process failed: " + e.ProcessFailedKind);
        try
        {
            if (view.CoreWebView2 != null) view.Reload();
        }
        catch
        {
            ShowFatal("界面进程异常退出。请从托盘菜单退出后重新打开。");
        }
    }

    // ------------------------------------------------------------ 后端

    private void StartLauncher()
    {
        try
        {
            string exe = Path.Combine(Paths.AppDir, "node.exe");
            string script = Path.Combine(Paths.AppDir, "launcher.js");
            if (!File.Exists(exe) || !File.Exists(script))
            {
                ShowFatal("安装目录里缺少 node.exe 或 launcher.js，请重新安装。");
                return;
            }
            ProcessStartInfo psi = new ProcessStartInfo(exe, "\"" + script + "\"");
            psi.WorkingDirectory = Paths.AppDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            // 告诉 launcher：窗口和托盘这边接管了，你只管后端。
            psi.EnvironmentVariables["PROTO_AGENT_SHELL"] = "1";
            psi.EnvironmentVariables["PROTO_AGENT_NO_TRAY"] = "1";
            // 反过来告诉它「我是谁」：壳被结束或崩溃时，后端要跟着收工。
            // 没有这一条，任务管理器里结束壳 = 托盘没了但 node.exe 还在后台跑，
            // 下次安装覆盖 node.exe 时就被它占着（NSIS 直接报「无法写入文件 node.exe」）。
            psi.EnvironmentVariables["PROTO_AGENT_SHELL_PID"] = Process.GetCurrentProcess().Id.ToString();
            launcherProcess = Process.Start(psi);
            launcherProcess.EnableRaisingEvents = true;
            launcherProcess.Exited += OnLauncherExited;
        }
        catch (Exception error)
        {
            ShowFatal("启动后端失败：" + error.Message);
        }
    }

    private void OnLauncherExited(object sender, EventArgs e)
    {
        if (quitting || !IsHandleCreated) return;
        // launcher 只在自己也不行的时候才退（后端反复起不来）。壳这边退避重拉几次，
        // 别把"用户以为在跑其实没有后端"这种状态留给界面。
        if (restartAttempts >= 3)
        {
            BeginInvoke(new Action(delegate { ShowFatal("后端已经连续退出，请从托盘菜单退出后重新打开。"); }));
            return;
        }
        restartAttempts += 1;
        Task.Delay(5000).ContinueWith(delegate
        {
            if (quitting || !IsHandleCreated) return;
            try
            {
                BeginInvoke(new Action(delegate
                {
                    StartLauncher();
                    try { if (view.CoreWebView2 != null) view.Reload(); } catch { }
                }));
            }
            catch { }
        });
    }

    private static Task<bool> ProbeAsync(string url)
    {
        return Task.Run(delegate
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Timeout = 2000;
                request.Proxy = null; // 本机回环不走系统代理
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                {
                    int code = (int)response.StatusCode;
                    return code >= 200 && code < 400;
                }
            }
            catch { return false; }
        });
    }

    private static async Task<bool> WaitBackendAsync(string url, int timeoutMs)
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (await ProbeAsync(url)) return true;
            await Task.Delay(300);
        }
        return false;
    }

    // ------------------------------------------------------------ 纸条（单实例唤起 / 安装器要求退出）

    private void SetupWatcher()
    {
        try
        {
            watcher = new FileSystemWatcher(Paths.DataDir);
            watcher.Filter = "*requested";
            watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite;
            watcher.Created += OnRequestedFile;
            watcher.Changed += OnRequestedFile;
            watcher.EnableRaisingEvents = true;
        }
        catch { }
    }

    private void OnRequestedFile(object sender, FileSystemEventArgs e)
    {
        if (InvokeRequired)
        {
            try { BeginInvoke(new Action<object, FileSystemEventArgs>(OnRequestedFile), sender, e); } catch { }
            return;
        }
        string name = e.Name;
        if (string.IsNullOrEmpty(name)) return;

        if (string.Equals(name, Path.GetFileName(Paths.OpenFile), StringComparison.OrdinalIgnoreCase))
        {
            Paths.Delete(Paths.OpenFile);
            ShowFromTray();
        }
        else if (string.Equals(name, Path.GetFileName(Paths.QuitFile), StringComparison.OrdinalIgnoreCase))
        {
            // 安装器要覆盖文件（或界面里的"退出"）：真退，不做隐藏。
            Paths.Delete(Paths.QuitFile);
            Quit();
        }
    }

    // ------------------------------------------------------------ 退出 / 回退

    private void Quit()
    {
        if (quitting) return;
        quitting = true;
        Paths.Write(Paths.QuitFile, "quit");
        try { tray.Visible = false; } catch { }
        Close();
    }

    public static void CleanupBackend()
    {
        Process process = launcherProcess;
        if (process != null)
        {
            try
            {
                // launcher 每 3 秒看一次 quit 纸条，收到就自己把后端收干净再退。
                if (!process.WaitForExit(6000))
                {
                    Program.KillTree(process.Id); // 等不到就按进程树清（后端是它的子进程）
                    process.WaitForExit(3000);
                }
            }
            catch { }
        }
        // 进程树之外还可能有后端：launcher 自己重启后端时 spawn 的是独立进程，老版本的 PowerShell
        // 启动器也留下过孤儿 node.exe。按安装目录再扫一遍，「托盘退出」就等于一个都不剩——
        // 否则用户下次安装会卡在「无法写入文件 node.exe」。
        try { Program.KillUnder(Paths.AppDir); } catch { }
    }

    private static bool LooksLikeMissingRuntime(Exception error)
    {
        Exception current = error;
        while (current != null)
        {
            if (current.GetType().Name.IndexOf("WebView2RuntimeNotFound", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            string message = current.Message ?? "";
            if (message.IndexOf("WebView2", StringComparison.OrdinalIgnoreCase) >= 0 &&
                (message.IndexOf("not installed", StringComparison.OrdinalIgnoreCase) >= 0 ||
                 message.IndexOf("找不到", StringComparison.Ordinal) >= 0 ||
                 message.IndexOf("没有安装", StringComparison.Ordinal) >= 0)) return true;
            current = current.InnerException;
        }
        return false;
    }

    /**
     * 没有 WebView2 运行时的机器（极简 Win10、被精简掉的系统）：不让用户卡在白屏，
     * 直接换回老的 Edge `--app=` 窗口。那一版关窗即退出进程，功能上不缺什么，只是重开慢。
     * 顺序很重要：先让此刻的 launcher 收干净（它会杀后端），再起老启动器 —— 否则两个后端撞端口。
     */
    private void FallbackToLegacy(Exception error)
    {
        MessageBox.Show(this,
            "这台机器没有 Microsoft Edge WebView2 运行时，改用兼容窗口打开（功能一样，重新打开会慢一点）。\n\n"
            + "装上 WebView2 运行时后会自动用回新的窗口。\n\n" + error.Message,
            "Proto Agent", MessageBoxButtons.OK, MessageBoxIcon.Warning);

        quitting = true;
        Paths.Write(Paths.QuitFile, "quit");
        CleanupBackend();
        launcherProcess = null;

        try
        {
            string exe = Path.Combine(Paths.AppDir, "ProtoAgent.exe");
            if (File.Exists(exe))
            {
                ProcessStartInfo psi = new ProcessStartInfo(exe);
                psi.WorkingDirectory = Paths.AppDir;
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
        }
        catch { }
        Close();
    }

    private void ShowFatal(string message)
    {
        if (InvokeRequired) { try { BeginInvoke(new Action<string>(ShowFatal), message); } catch { } return; }
        splash.Visible = true;
        view.Visible = false;
        splash.Text = message;
        try { tray.ShowBalloonTip(8000, "Proto Agent 启动失败", message, ToolTipIcon.Error); } catch { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            try { if (watcher != null) watcher.Dispose(); } catch { }
            try { tray.Visible = false; tray.Dispose(); } catch { }
        }
        base.Dispose(disposing);
    }
}
