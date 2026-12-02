!include "FileFunc.nsh"

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "欢迎安装三角洲战绩台"
  !define MUI_WELCOMEPAGE_TEXT "三角洲战绩台支持查询战绩和离线识别截图中的物品。应用将仅为当前 Windows 用户安装。"
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customUnWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "卸载三角洲战绩台"
  !define MUI_WELCOMEPAGE_TEXT "此向导将移除程序和快捷方式。本机保存的战绩和截图补录数据会保留。"
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

!ifndef BUILD_UNINSTALLER
Var XtsRegisteredDir
Var XtsDirectoryError
Var XtsValidatedDir

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  !insertmacro setInstallModePerUser
  StrCpy $hasPerMachineInstallation "0"
  ReadRegStr $XtsRegisteredDir HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} ${Silent}
    Call XtsVerifyBeforeInstall
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
  !define MUI_DIRECTORYPAGE_TEXT_TOP "请选择本地磁盘上的新建或空文件夹。卸载时将移除整个程序文件夹，请不要把其他文件存放在这里。"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE XtsSkipDirectoryForUpgrade
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE XtsValidateSelection
  !insertmacro MUI_PAGE_DIRECTORY
  !define MUI_PAGE_CUSTOMFUNCTION_PRE XtsVerifyBeforeInstall
!macroend

Function XtsSkipDirectoryForUpgrade
  StrCmp $XtsRegisteredDir "" +2
  Abort
FunctionEnd

Function XtsValidateSelection
  Call XtsCheckDirectory
  StrCmp $XtsDirectoryError "" +3
  MessageBox MB_OK|MB_ICONEXCLAMATION "$XtsDirectoryError"
  Abort
FunctionEnd

Function XtsVerifyBeforeInstall
  StrCmp $XtsRegisteredDir "" +2
  StrCpy $INSTDIR $XtsRegisteredDir
  Call XtsCheckDirectory
  StrCmp $XtsDirectoryError "" xtsCanInstall
  MessageBox MB_OK|MB_ICONSTOP "$XtsDirectoryError" /SD IDOK
  SetErrorLevel 2
  Quit

  xtsCanInstall:
    StrCpy $INSTDIR $XtsValidatedDir
FunctionEnd

Function XtsCheckDirectory
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5

  StrCpy $XtsDirectoryError ""
  StrCpy $0 $INSTDIR
  StrCpy $2 $0 2 1
  StrCmp $2 ":\" 0 xtsInvalidPath
  System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r4, p 0) i .r2'
  StrCmp $2 0 xtsInvalidPath
  IntCmp $2 ${NSIS_MAX_STRLEN} xtsInvalidPath 0 xtsInvalidPath
  StrCpy $0 $4
  StrCpy $5 $0 3
  StrCmp $0 $5 xtsInvalidPath
  StrCpy $2 $0 1 -1
  StrCmp $2 "\" 0 +2
  StrCpy $0 $0 -1
  StrCpy $XtsValidatedDir $0
  StrCpy $4 "$APPDATA\${PRODUCT_NAME}\"
  StrLen $3 "$0\"
  StrCpy $4 $4 $3
  StrCmp "$0\" $4 xtsDirectoryOverlapsData
  System::Call 'kernel32::GetDriveTypeW(w r5) i .r2'
  StrCmp $2 3 0 xtsInvalidPath
  StrCpy $1 6

  xtsInspectPath:
    System::Call 'kernel32::GetFileAttributesW(w r0) i .r2 ?e'
    Pop $3
    StrCmp $2 "-1" xtsCheckMissingDirectory
    IntOp $4 $2 & 0x410
    StrCmp $4 16 0 xtsInvalidPath
    StrCmp $1 0 xtsCheckParent
    System::Call 'kernel32::CreateFileW(w r0, i r1, i 7, p 0, i 3, i 0x02000000, p 0) p .r2 ?e'
    Pop $3
    StrCmp $2 "-1" xtsDirectoryUnavailable
    System::Call 'kernel32::CloseHandle(p r2) i'
    StrCmp $1 6 0 xtsWritable
    StrCmp $INSTDIR $XtsRegisteredDir 0 xtsCheckEmpty
    IfFileExists "$0\${PRODUCT_FILENAME}.exe" 0 xtsCheckEmpty
    IfFileExists "$0\Uninstall ${PRODUCT_FILENAME}.exe" xtsWritable

  xtsCheckEmpty:
    System::Call 'shlwapi::PathIsDirectoryEmptyW(w r0) i .r2'
    StrCmp $2 1 xtsWritable
    StrCpy $XtsDirectoryError "安装文件夹不为空或无法读取。请选择新建或空的文件夹。$\r$\n$0"
    Goto xtsDirectoryReady

  xtsWritable:
    StrCpy $1 0
    Goto xtsCheckParent

  xtsCheckMissingDirectory:
    StrCmp $0 $5 xtsDirectoryUnavailable
    StrCmp $1 0 xtsDirectoryUnavailable
    StrCmp $3 2 xtsFindWritableParent
    StrCmp $3 3 0 xtsDirectoryUnavailable

  xtsFindWritableParent:
    StrCpy $1 4

  xtsCheckParent:
    StrCmp $0 $5 xtsDirectoryReady
    ${GetParent} "$0" $4
    StrCmp $4 "" xtsInvalidPath
    StrCpy $2 $4 1 -1
    StrCmp $2 ":" 0 +2
    StrCpy $4 $5
    StrCpy $0 $4
    Goto xtsInspectPath

  xtsDirectoryOverlapsData:
    StrCpy $XtsDirectoryError "程序目录不能覆盖战绩数据目录。请选择其他新建或空的文件夹。$\r$\n$INSTDIR"
    Goto xtsDirectoryReady

  xtsInvalidPath:
    StrCpy $XtsDirectoryError "请选择本地固定磁盘上的专用文件夹。不能使用磁盘根目录、网络路径、文件或目录链接。$\r$\n$INSTDIR"
    Goto xtsDirectoryReady

  xtsDirectoryUnavailable:
    StrCpy $XtsDirectoryError "安装器无法使用所需目录。$\r$\n$\r$\n安装目录 $INSTDIR$\r$\n检查路径 $0$\r$\nWindows 错误码 $3"

  xtsDirectoryReady:
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
!endif
