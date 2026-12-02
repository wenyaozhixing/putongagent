; Windows 精简版安装包（NSIS）。
;
; 名字里**不带 "lite"**：对用户来说 Windows 版就只有一个产品，界面和 API 里也没有"运行时"这一层，
; "精简版"是我们的实现细节（不带 dsh/claude、不带 Electron 内核），不该出现在安装包名、快捷方式和
; 「应用和功能」列表里。
;
; 打包：makensis /DPAYLOAD=<解包目录> /DVERSION=<版本> /DOUTFILE=<输出 exe> installer.nsi
; 具体流程见同目录 README.md。
Unicode true
!include "MUI2.nsh"

!ifndef PAYLOAD
  !define PAYLOAD "."
!endif
!ifndef VERSION
  !define VERSION "0.0.0"
!endif
!ifndef OUTFILE
  !define OUTFILE "ProtoAgentSetup.exe"
!endif

Name "Proto Agent"
OutFile "${OUTFILE}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
; 装到用户目录而不是 Program Files：装的时候不用提权（RequestExecutionLevel user），
; 装完也不会有"Program Files 不可写"那类问题。
InstallDir "$LOCALAPPDATA\Programs\ProtoAgent"
; 记住上次装到哪：没有这条，$INSTDIR 永远是上面那个硬编码目录，早期装到别处（例如 C:\dev\pa-install）
; 的机器升级时会把新版装进**第二份目录**——于是「两个 Proto Agent」、升级看起来永远不生效。
; **不用 /D=**：它必须是最后一个参数且不能带引号，用户名带空格就废。
InstallDirRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "InstallLocation"

; 有 exe 被占用、已排到重启后替换时置 "1"（见 ReplaceOneExe）：装完不自动拉起，改为提示重启。
Var RebootNeeded

!define MUI_ICON "${PAYLOAD}\icon.ico"
!define MUI_UNICON "${PAYLOAD}\icon.ico"
; 向导一露面就置顶（见 ProtoAgentGuiInit）：这是从应用里在线升级时弹出来的窗口，
; 用户此刻正盯着应用自己的窗口（Edge 的 app 模式），不置顶就很容易被挡在后面，
; 观感就是“点了安装，什么都没发生”。
!define MUI_CUSTOMFUNCTION_GUIINIT ProtoAgentGuiInit
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

; 把向导窗口提到最前面并抢到焦点。
; 从「设置 → 升级」点安装时，这个安装包是被 explorer.exe 间接拉起的后台进程，Windows 的前台锁
; 不允许它自己抢焦点——观感就是"点了安装，只有任务栏闪一下，窗口始终在后面"。三招按顺序用：
;   1) 模拟一次 Alt 键：系统认定用户刚有键盘输入，前台锁立刻放行（老办法，无副作用）；
;   2) 挂到当前前台窗口的线程上再 SetForegroundWindow，这次才算"同一线程的请求"；
;   3) 最后 ShowWindow + 置顶，既保证可见，也保证整个安装期间压在最上面。
; 早期版本只写了置顶 + SetForegroundWindow，在后台进程启动的场景下两句都无效。
Function ProtoAgentGuiInit
  Push $0
  Push $1
  Push $2
  System::Call 'user32::keybd_event(i 0x12, i 0, i 0, i 0)'
  System::Call 'user32::keybd_event(i 0x12, i 0, i 2, i 0)'
  System::Call 'user32::GetForegroundWindow() i .r2'
  System::Call 'user32::GetWindowThreadProcessId(i r2, i 0) i .r0'
  System::Call 'kernel32::GetCurrentThreadId() i .r1'
  System::Call 'user32::AttachThreadInput(i r1, i r0, i 1)'
  System::Call 'user32::SetForegroundWindow(i $HWNDPARENT)'
  System::Call 'user32::AttachThreadInput(i r1, i r0, i 0)'
  System::Call 'user32::ShowWindow(i $HWNDPARENT, i 5)'
  System::Call 'user32::SetWindowPos(i $HWNDPARENT, i -1, i 0, i 0, i 0, i 0, i 0x0043)'
  System::Call 'user32::BringWindowToTop(i $HWNDPARENT)'
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; 试验期那版叫 "Proto Agent Lite"（目录 ProtoAgentLite）。同一个产品的旧名字，
; 留着会在桌面和「应用和功能」里各出现一条，用户分不清装哪个。装新版时顺手清掉：
; 先请它自己的卸载器静默跑一遍（HKCU 那几条只有用户身份才删得掉），再 RMDir 兜底。
!macro CleanLegacy
  IfFileExists "$LOCALAPPDATA\Programs\ProtoAgentLite\Uninstall.exe" 0 +2
    ExecWait '"$LOCALAPPDATA\Programs\ProtoAgentLite\Uninstall.exe" /S'
  Delete "$DESKTOP\Proto Agent Lite.lnk"
  RMDir /r "$SMPROGRAMS\Proto Agent Lite"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgentLite"
  RMDir /r "$LOCALAPPDATA\Programs\ProtoAgentLite"
!macroend

;
; 覆盖安装 / 卸载前，先请正在跑的旧版本自己退出。
;
; 不这么做会直接报「不能打开要写入的文件: …\node.exe」（NSIS 覆盖不了正在运行的 exe），
; 用户得自己去任务管理器里结束进程 —— 升级流程里最没必要的一步。
;
; 为什么先递纸条、不直接杀：① 纸条（quit.requested）是启动器本来就支持的退出信号，
; 收到它会**自己收尾**——关 Edge 窗口、停托盘、停后端、删锁文件；② 任务栏窗口与托盘图标都
; 不是 $INSTDIR 里的进程，硬杀启动器会留下无主窗口和托盘图标。所以纸条优先，杀只是兜底。
;
; 为什么只杀 $INSTDIR 里的进程：用户机器上可能有别的 node.exe（他自己跑的项目），
; taskkill /IM node.exe 会一起杀掉。按 ExecutablePath 过滤只命中装在我们目录里的那几个。
;
; 为什么要 `CloseRunningAppBody` 这个宏：NSIS 里卸载器的函数必须叫 `un.xxx`，且标签是全局的——
; 同一个函数体插两次会撞标签名，所以标签带上 `${ID}`（A/B）来区分。

; 强杀装在我们目录里的**任何**进程（不限进程名）。
;
; 早先只按名字杀 node.exe / ProtoAgent.exe / ProtoAgentShell.exe，漏掉了两种真实残留：
;   · 老版本（Edge 启动器时代）的 powershell.exe 壳：杀掉 node.exe 后它会再拉一个起来，
;     安装器等 22 秒也没等到可写的文件，然后就照原样往下抽取 → 报「无法写入文件 node.exe」；
;   · 壳被任务管理器结束、后端脱了进程树独活（新版已让 launcher 盯壳的 pid 自己收工）。
; 所以这里改成「路径在 $INSTDIR 下就算我们的」。`$$_.ProcessId -ne $$PID` 是排除这段 PowerShell 自己：
; 命令行里也带着 $INSTDIR，不排除就会自杀，杀一半就没了。
!macro ForceKillInDir
  nsExec::ExecToLog `powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$PID -and ($$_.ExecutablePath -like '$INSTDIR\*') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
  Pop $2
!macroend

!macro CloseRunningAppBody ID
  ; 安装器要覆盖 node.exe，而旧版本（启动器与后端都是这个文件）不退出就写不进去。
  ;
  ; 纸条**无条件**写。早先的写法是先判断「有没有进程跑在 $INSTDIR 里」再决定写不写，那个判断
  ; 一旦为假（ExecutablePath 在某些权限/位数组合下为空，或进程恰好被监督者在同一瞬间拉起），
  ; 接下来就什么都没做，用户在抽取文件这一步看到 NSIS 那句原始的「不能打开要写入的文件」。
  ; 误留一张纸条的代价很小：启动器启动时会丢弃超过 60 秒的旧纸条，本宏末尾也会把两张都删掉。
  ;
  ; 数据目录 0.1.41 起从 PutongAgentLite 改名为 ProtoAgent（与全量版 / 平台默认目录一致）。
  ; 升级时旧版还在旧目录里看着，新版看新目录——两边都递纸条，谁在跑谁退。目录不存在就别创建，
  ; 否则会挡住启动器「首次运行把旧目录整体搬过来」的迁移。
  IfFileExists "$LOCALAPPDATA\ProtoAgent\*.*" 0 closeRunningNoNoteA${ID}
  FileOpen $0 "$LOCALAPPDATA\ProtoAgent\quit.requested" w
  FileWrite $0 "installer"
  FileClose $0
  closeRunningNoNoteA${ID}:
  IfFileExists "$LOCALAPPDATA\PutongAgentLite\*.*" 0 closeRunningNoNoteB${ID}
  FileOpen $0 "$LOCALAPPDATA\PutongAgentLite\quit.requested" w
  FileWrite $0 "installer"
  FileClose $0
  closeRunningNoNoteB${ID}:
  ; 等到 node.exe 真的能写为止，而不是数进程数——进程刚退句柄还没释放、监督者又拉起一个，
  ; 这两种情况下「进程没了」和「文件能写」不是一回事，而安装器接下来干的就是写这个文件。
  ; 判据：能以 Open/ReadWrite/None 打开 = 没人占；打开失败 = 还占着。
  ; 正常情况启动器 3 秒内看到纸条就自己收工，12 秒是给它收尾的余量。
  StrCpy $1 0
  closeRunningWait${ID}:
    Sleep 1000
    nsExec::Exec `powershell -NoProfile -ExecutionPolicy Bypass -Command "$$p='$INSTDIR\node.exe'; if (Test-Path $$p) { try { $$f=[IO.File]::Open($$p,'Open','ReadWrite','None'); $$f.Close() } catch { exit 0 } }; exit 1"`
    Pop $2
    StrCmp $2 "0" 0 closeRunningDone${ID}
    IntOp $1 $1 + 1
    IntCmp $1 12 0 closeRunningWait${ID} 0
    ; 静默模式（/S，手工批量装或企业分发）下没人能点这个框，弹出来就是一个永挂住的安装进程。
    ; 应用内的在线升级**不走 /S**（它只是把安装包用普通窗口打开，见 desktop-update.ts 的 install）。
    IfSilent closeRunningForce${ID}
    MessageBox MB_OK|MB_ICONEXCLAMATION "旧版本没有自己退出（可能是没装托盘、或卡住了）。安装程序将强制结束它，请先关掉已打开的窗口。"
  closeRunningForce${ID}:
    ; 用一个宏复用：按路径过滤而不是 taskkill /IM node.exe，用户自己的 node 不能误杀。
    !insertmacro ForceKillInDir
    ; 强杀之后再确认一次：监督者可能抢先又拉了一个后端（launcher.js 的退避重启）。
    StrCpy $1 0
    closeRunningForceWait${ID}:
      Sleep 1000
      nsExec::Exec `powershell -NoProfile -ExecutionPolicy Bypass -Command "$$p='$INSTDIR\node.exe'; if (Test-Path $$p) { try { $$f=[IO.File]::Open($$p,'Open','ReadWrite','None'); $$f.Close() } catch { exit 0 } }; exit 1"`
      Pop $2
      StrCmp $2 "0" 0 closeRunningDone${ID}
      IntOp $1 $1 + 1
      IntCmp $1 10 0 closeRunningReKill${ID} 0
      Goto closeRunningDone${ID}
    closeRunningReKill${ID}:
      !insertmacro ForceKillInDir
      Goto closeRunningForceWait${ID}
  closeRunningDone${ID}:
  ; 收掉没被消耗掉的纸条（新旧两个数据目录都要清），否则下次启动会被它误杀。
  Delete "$LOCALAPPDATA\ProtoAgent\quit.requested"
  Delete "$LOCALAPPDATA\PutongAgentLite\quit.requested"
!macroend

Function CloseRunningApp
  !insertmacro CloseRunningAppBody A
FunctionEnd

; 装 node.exe / 窗口壳 / 老启动器这三件「可能正被旧版本占着」的 exe。
;
; 为什么不直接 File：它们正被占时 File 会让整个安装失败，且用户没有任何可选项。
; 这里先让它们以 `<名字>.new` 落地（没人占，一定写得进去），再由 ReplaceOneExe 搬运。
Function ReplaceRuntimeExes
  StrCpy $RebootNeeded "0"
  SetOutPath "$INSTDIR"
  File /oname=node.exe.new "${PAYLOAD}\node.exe"
  StrCpy $R0 "$INSTDIR\node.exe"
  Call ReplaceOneExe
  File /oname=ProtoAgentShell.exe.new "${PAYLOAD}\ProtoAgentShell.exe"
  StrCpy $R0 "$INSTDIR\ProtoAgentShell.exe"
  Call ReplaceOneExe
  File /oname=ProtoAgent.exe.new "${PAYLOAD}\ProtoAgent.exe"
  StrCpy $R0 "$INSTDIR\ProtoAgent.exe"
  Call ReplaceOneExe
FunctionEnd

; $R0 = 目标路径（源是同目录下的 `$R0.new`）。
;
; 搬运失败（文件被占）→ 强杀 $INSTDIR 下的进程 → 700ms 后再搬，最多 15 轮（≈10 秒）。
; 仍然不行（杀毒拦写、权限、句柄迟迟不放）→ Rename /REBOOTOK 排到重启时替换，并置 $RebootNeeded，
; 装完提示用户重启 —— 也就是**安装本身永远不因为一个被占的文件失败**。
Function ReplaceOneExe
  nsExec::ExecToLog `powershell -NoProfile -ExecutionPolicy Bypass -Command "$$src='$R0.new'; $$dst='$R0'; for ($$i=0; $$i -lt 15; $$i++) { try { [IO.File]::Copy($$src,$$dst,$$true); Remove-Item -LiteralPath $$src -Force -ErrorAction SilentlyContinue; exit 0 } catch { Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$PID -and ($$_.ExecutablePath -like '$INSTDIR\*') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 700 } }; exit 1"`
  Pop $2
  StrCmp $2 "0" replaceOneDone
  Rename /REBOOTOK "$R0.new" "$R0"
  StrCpy $RebootNeeded "1"
  replaceOneDone:
FunctionEnd

Function un.CloseRunningApp
  !insertmacro CloseRunningAppBody B
FunctionEnd

Section "Install"
  !insertmacro CleanLegacy
  Call CloseRunningApp
  SetOutPath "$INSTDIR"
  ; 升级清理：旧版本（0.1.30–0.1.38）的打包把模板目录里的真实会话/附件一起装了进来，
  ; 0.1.36 起还把 pi 的 102 个 examples .ts 带了进来。新包不含这些文件，但 NSIS 覆盖安装
  ; **不会删除旧文件**——用户升级后它们会一直留在安装目录里。所以每次安装先显式清掉：
  ;   - meta-agent\sessions：真实会话 + 附件，必须消失；
  ;   - examples：新版只带一个 README 占位，下面的 File /r 会重新铺进去。
  ; 这两条只动安装目录，不碰 %LOCALAPPDATA%\ProtoAgent 里的用户数据。
  RMDir /r "$INSTDIR\meta-agent\sessions"
  RMDir /r "$INSTDIR\examples"
  ; 启动.cmd 是开发期的手工启动脚本；*.nsi 是打包脚本自己；两个 exe 由下面的 makensis 步骤生成，
  ; 不跟着 payload 一起拷，避免把旧名字的启动器带进新包。
  ;
  ; node.exe / ProtoAgentShell.exe / ProtoAgent.exe 也**不跟着 File /r 走**：这三个最可能正被旧版本占着，
  ; 而 NSIS 的 File 一旦写不进去就是整包硬失败（用户看到「抽取: 无法写入文件 node.exe」，除了关掉什么都没法做）。
  ; 它们的做法是「先以 .new 落地（新名字没人占，一定能写），再搬运」，见下面的 ReplaceOneExe：
  ; 搬不动就强杀 $INSTDIR 下的进程再重试，实在不行就排到重启时替换。
  File /r /x "启动.cmd" /x "*.nsi" /x "ProtoAgentLite.exe" /x "启动器.exe" /x "node.exe" /x "ProtoAgentShell.exe" /x "ProtoAgent.exe" "${PAYLOAD}\*.*"
  Delete "$INSTDIR\启动器.exe"
  Delete "$INSTDIR\ProtoAgentLite.exe"
  Call ReplaceRuntimeExes
  Delete "$INSTDIR\Uninstall.exe"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 快捷方式指向窗口壳（WebView2），壳坏/缺时才回退到老的 Edge 启动器：
  ; 两者共享同一个数据目录与同一份后端，换个宿主不影响用户数据。
  StrCpy $3 "$INSTDIR\ProtoAgentShell.exe"
  IfFileExists "$INSTDIR\ProtoAgentShell.exe" +2 0
  StrCpy $3 "$INSTDIR\ProtoAgent.exe"
  CreateShortcut "$DESKTOP\Proto Agent.lnk" "$3" "" "$INSTDIR\icon.ico"
  CreateDirectory "$SMPROGRAMS\Proto Agent"
  CreateShortcut "$SMPROGRAMS\Proto Agent\Proto Agent.lnk" "$3" "" "$INSTDIR\icon.ico"
  CreateShortcut "$SMPROGRAMS\Proto Agent\Uninstall.lnk" "$INSTDIR\Uninstall.exe"

  ; 旧副本清理：上一次装到了别的目录（例如早期手工装到 C:\dev\pa-install）时，装完把那份删掉。
  ; 否则机器上同时存在两份程序——点旧的进去看到的还是旧版本，界面里的「程序目录」也对不上，
  ; 用户观感就是「安装目录显示不对 / 有两个 Proto Agent」。只删注册表里记录过的上一份，
  ; 删不掉（被占用）就留着，不影响这一份。
  ReadRegStr $2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "InstallLocation"
  StrCmp $2 "" legacyDone 0
  StrCmp $2 "$INSTDIR" legacyDone 0
  IfFileExists "$2\ProtoAgent.exe" 0 legacyDone
  RMDir /r "$2"
  legacyDone:

  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "DisplayName" "Proto Agent"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "UninstallString" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "DisplayIcon" "$3"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent" "Publisher" "Proto Agent"

  ; 装完直接把它打开：用户等着看新版本，不该再去桌面找图标。
  ; **应用内的在线升级就走这一条**（安装包被普通窗口打开 → 用户点「安装」→ 这里拉起新版），
  ; 所以"升级完自己回来"不依赖任何我们自己的脚本，安装器是唯一保证活到最后的进程。
  ; 静默安装（/S，手工批量装）不在这里开：那种场景下没有人正等着看界面。
  ; 被占的文件已排到重启后替换时不拉：拉起来跑的还是旧文件，不如让用户先重启。
  StrCmp $RebootNeeded "1" skipLaunch 0
  IfSilent skipLaunch
  ExecShell "open" "$3"
  skipLaunch:
  StrCmp $RebootNeeded "1" 0 rebootNoteDone
  IfSilent rebootNoteDone
  MessageBox MB_OK|MB_ICONINFORMATION "安装完成。有几个文件正被占用，新版本已排到重启后替换，请重启电脑后再打开 Proto Agent。"
  rebootNoteDone:
SectionEnd

Section "Uninstall"
  ; 卸载时后端可能还在跑（node.exe 占着安装目录里的文件），删不干净就会留下半个安装目录。
  ; 与安装同一条路：先请它自己退（纸条），不行再按目录精准杀 —— 绝不按名字杀 node。
  Call un.CloseRunningApp
  Delete "$DESKTOP\Proto Agent.lnk"
  RMDir /r "$SMPROGRAMS\Proto Agent"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\ProtoAgent"
  RMDir /r "$INSTDIR"
SectionEnd
