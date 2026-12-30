; The wizard and silent updates share the same per-user installation.
!include "common.nsh"
!include "MUI2.nsh"
; Use electron-builder's directory selection in per-user mode.
!define ONE_CLICK
!ifdef INSTALL_MODE_PER_ALL_USERS_REQUIRED
  !undef INSTALL_MODE_PER_ALL_USERS_REQUIRED
!endif
!include "multiUser.nsh"
!undef ONE_CLICK
!include "installer.nsh"
!include "program-files.nsh"

RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"

Var appExe

!include "update.nsh"

!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION StartInstalledApp
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE SelectInstallFolder
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro addLangs
!include /CHARSET=UTF8 "i18n\install.nsh"

!macro lockInstaller NAME
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "${NAME}") p .r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    ${If} ${isForceRun}
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_SETFOREGROUND|MB_TOPMOST "$(installerBusy)"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(installerBusy)" /SD IDOK
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

; A fresh empty folder can be selected by installers of two products at once.
!macro requireInstallerLock
  !insertmacro lockInstaller "io.github.rtmhjx.tina-products.install"
  !insertmacro lockInstaller "${APP_GUID}"
!macroend

!macro refuseDirectory
  MessageBox MB_OK|MB_ICONSTOP "$(wrongFolder)" /SD IDOK
  SetErrorLevel 2
  Abort
!macroend

Function .onInit
  !insertmacro check64BitAndSetRegView
  !ifdef APP_ARM64
    !ifndef APP_64
      ${IfNot} ${IsNativeARM64}
        MessageBox MB_OK|MB_ICONSTOP "$(arm64Required)" /SD IDOK
        SetErrorLevel 2
        Quit
      ${EndIf}
    !endif
  !endif
  !insertmacro setInstallModePerUser
  ; Preserve the default directory used by unattended fresh installs.
  !insertmacro GetDParameter $0
  ${If} ${Silent}
  ${AndIfNot} ${isUpdated}
  ${AndIf} $0 == ""
  ${AndIf} $perUserInstallationFolder == ""
    StrCpy $INSTDIR "$PROFILE\${PRODUCT_FILENAME}"
  ${EndIf}
  !ifdef APP_ARM64_UNPACKED_SIZE
    SectionSetSize 0 ${APP_ARM64_UNPACKED_SIZE}
  !else
    SectionSetSize 0 ${APP_64_UNPACKED_SIZE}
  !endif
FunctionEnd

Function SelectInstallFolder
  Call IdentifyInstallation
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "$(wrongFolder)"
    Abort
  ${EndIf}
FunctionEnd

Function StartInstalledApp
  SetOutPath "$INSTDIR"
  ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" ""
FunctionEnd

Section "Install" INSTALL_SECTION_ID
  !insertmacro requireInstallerLock
  ; Silent /D installs do not pass through the directory page.
  Call IdentifyInstallation
  ${If} ${Errors}
    !insertmacro refuseDirectory
  ${EndIf}
  ${If} ${isUpdated}
  ${AndIf} $ownsPreviousFiles == 0
  ${AndIf} $activeTransaction == 0
    !insertmacro refuseDirectory
  ${EndIf}
  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  Call InstallPayload
  ${If} ${Silent}
  ${AndIf} ${isForceRun}
    Call StartInstalledApp
  ${EndIf}
SectionEnd

Function un.onInit
  !insertmacro check64BitAndSetRegView
  SetShellVarContext current
FunctionEnd

!macro removeProgramFile NAME
  ${If} ${FileExists} "$INSTDIR\${NAME}\*.*"
    RMDir /r "$INSTDIR\${NAME}"
  ${Else}
    Delete "$INSTDIR\${NAME}"
  ${EndIf}
!macroend

Section "Uninstall"
  !insertmacro requireInstallerLock
un_wait_for_app:
  Call un.IdentifyInstallation
  ${If} ${Errors}
  ${OrIf} $ownsPreviousFiles == 0
  ${OrIf} $activeTransaction != 0
    !insertmacro refuseDirectory
  ${EndIf}
  !insertmacro waitForApp
  ${If} $0 != 0
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY un_wait_for_app
    SetErrorLevel 2
    Abort
  ${EndIf}
  SetOutPath $TEMP
  !insertmacro forProgramFiles removeProgramFile
  !insertmacro setInstallPaths
  Call un.CleanRetired
  RMDir "$INSTDIR"
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 == $INSTDIR
    WinShell::UninstAppUserModelId "${APP_ID}"
    WinShell::UninstShortcut "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
    DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY}"
    DeleteRegKey HKCU "${INSTALL_REGISTRY_KEY}"
  ${EndIf}
SectionEnd
