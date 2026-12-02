# 精简版启动器用到的三件 Windows 外壳能力（都走 .NET，不额外带依赖）。
#
# 为什么单独一个 PowerShell 脚本：精简版刻意不带 Electron（省 300MB 内核），但"托盘图标"和
# "一个系统弹框"这两件事在 Windows 上是现成的 .NET 能力（WinForms），起一次 powershell 就有，
# 不必为它们塞一个 GUI 框架进安装包。
#
# 四个动作（由 launcher.js 调）：
#   activate  把已经有标题的窗口叫到前面（第二个启动器不另开窗口）；找到退出码 0，没找到 1。
#   activate  把已有窗口叫到前面（没有就退出码 1）
#   alert     一个「知道」弹框（只给信息，不问问题）
#   tray      托盘图标 + 菜单（打开主界面 / 退出都只写纸条）
#   alert     一个「确定」弹框（只告知，不要用户做选择；如"这台机器没有 git"）。
#   tray      托盘图标 + 右键菜单（打开主界面 / 退出），阻塞运行到进程被杀。
#             「打开主界面」与双击都**只写一张纸条**（-OpenFile）：真正开窗的是启动器——只有它
#             知道窗口还在不在（关掉窗口后 Edge 进程就没了，这里无处可叫）。
#             「退出」同样只写纸条（-QuitFile），真正的收尾由 launcher.js 做。
param(
  [Parameter(Mandatory = $true)][ValidateSet('activate', 'alert', 'tray')][string]$Action,
  [string]$Title = 'Proto Agent',
  [string]$Message = '',
  # 不能叫 `-Pid`：`$PID` 是 PowerShell 的只读自动变量，绑参时会直接报错。
  [int]$WindowPid = 0,
  [string]$IconPath = '',
  [string]$QuitFile = '',
  [string]$OpenFile = ''
)

$ErrorActionPreference = 'Stop'

switch ($Action) {
  'activate' {
    # 三条找窗口的路，按准到宽：启动器 spawn 的那个窗口进程（-WindowPid）→ 该进程的窗口句柄 →
    # AppActivate（按 pid / 按标题，Edge 的 app 窗口标题 = 页面标题）。都不行就返回 1，
    # 由启动器重新开一个窗口——**不能**在这里假装成功，那正是「右键菜单打开主界面没反应」。
    try {
      $activated = $false
      if ($WindowPid -gt 0) {
        $proc = Get-Process -Id $WindowPid -ErrorAction SilentlyContinue
        if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
          try {
            Add-Type -Namespace ProtoAgent -Name Win32 -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hWnd, int nCmdShow); [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);'
            # 9 = SW_RESTORE：最小化的窗口只 SetForegroundWindow 是提不上来的。
            [void][ProtoAgent.Win32]::ShowWindow($proc.MainWindowHandle, 9)
            [void][ProtoAgent.Win32]::SetForegroundWindow($proc.MainWindowHandle)
            $activated = $true
          } catch { $activated = $false }
        }
      }
      if (-not $activated) {
        # 浏览器是多进程的：窗口有时挂在另一个 msedge 进程上，pid 的 MainWindowHandle 就是 0。
        # AppActivate 会自己去找那个进程的窗口，按 pid 失败再按标题模糊匹配。
        $shell = New-Object -ComObject WScript.Shell
        if ($WindowPid -gt 0) { $activated = [bool]$shell.AppActivate($WindowPid) }
        if (-not $activated -and $Title) { $activated = [bool]$shell.AppActivate($Title) }
      }
      if ($activated) { exit 0 } else { exit 1 }
    } catch { exit 1 }
  }

  'alert' {
    Add-Type -AssemblyName System.Windows.Forms
    # 只要一个「知道」：给用户的信息，不问问题（所以不用 YesNo）。
    [void][System.Windows.Forms.MessageBox]::Show(
      $Message, $Title,
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Warning
    )
    exit 0
  }

  'tray' {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    $icon = New-Object System.Windows.Forms.NotifyIcon
    if ($IconPath -and (Test-Path -LiteralPath $IconPath)) {
      $icon.Icon = New-Object System.Drawing.Icon($IconPath)
    } else {
      # 没有图标文件也要能用：拿系统自带的应用程序图标顶一下，比不显示托盘好。
      $icon.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon((Get-Process -Id $PID).Path)
    }
    # NotifyIcon.Text 上限 63 个字符，超了会抛异常。
    $icon.Text = 'Proto Agent'

    $menu = New-Object System.Windows.Forms.ContextMenuStrip
    $open = $menu.Items.Add('打开主界面')
    # 只写纸条，不在这里 Start-Process：真正开窗的是在跑的那个启动器（它才知道窗口是不是已经关了，
    # 再 spawn 一个新进程只会又走一遍单实例，还多闪一个黑框）。
    $open.add_Click({ if ($script:OpenFile) { Set-Content -LiteralPath $script:OpenFile -Value 'open' -Encoding ASCII } })
    [void]$menu.Items.Add('-')
    $quit = $menu.Items.Add('退出')
    $quit.add_Click({ Set-Content -LiteralPath $script:QuitFile -Value 'quit' -Encoding ASCII })

    $icon.ContextMenuStrip = $menu
    # 托盘图标的惯例语义：**左键单击 = 执行默认动作**（这里是打开主界面），右键 = 弹菜单。
    # 只挂单击不挂双击：双击必然先触发两次单击，两个事件都挂就会一下开出两个窗口。
    # 连点时用 400ms 节流——用户双击的意图是“开一个”，不该变成两张开窗请求。
    $script:lastOpenTick = 0
    $icon.add_MouseClick({
      param($sender, $e)
      if ($e.Button -ne [System.Windows.Forms.MouseButtons]::Left) { return }
      if (-not $script:OpenFile) { return }
      $now = [DateTime]::UtcNow.Ticks
      if ($now - $script:lastOpenTick -lt 4000000) { return }
      $script:lastOpenTick = $now
      Set-Content -LiteralPath $script:OpenFile -Value 'open' -Encoding ASCII
    })
    $icon.Visible = $true

    [System.Windows.Forms.Application]::Run()
  }
}
