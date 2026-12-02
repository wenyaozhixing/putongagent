; 精简版启动器 exe：一个只负责"用 shell 打开 node.exe 跑 launcher.js"的极薄外壳。
;
; 为什么用 ExecShell 而不是 nsExec/ExecWait：启动器 exe 一退出就会**连带杀掉自己的子进程**，
; 用 nsExec 起后端等于后端刚起来就被带走（这是实测踩过的坑，表现为"界面打不开"）。
; ShellExecute 出去的进程不属于启动器，启动器退出它照样活着。
;
; 打包：makensis /DPAYLOAD=<解包目录> /DOUTFILE=<输出 exe> launcher.nsi
Unicode true
Name "Proto Agent"
!ifndef PAYLOAD
  !define PAYLOAD "."
!endif
!ifndef OUTFILE
  !define OUTFILE "ProtoAgent.exe"
!endif
OutFile "${OUTFILE}"
RequestExecutionLevel user
SilentInstall silent
Icon "${PAYLOAD}\icon.ico"
Section
  ExecShell "open" "$EXEDIR\node.exe" '"$EXEDIR\launcher.js"' SW_HIDE
SectionEnd
