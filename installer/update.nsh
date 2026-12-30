; An active transaction owns new/ and old/. Before apply, any files in old/ can
; go straight back. After apply starts, recovery first moves the new files back
; out of the way. After commit, recovery only finishes registration.
!include "TextFunc.nsh"
!include "nsProcess.nsh"
Var updateDir
Var cleanupDir
Var installLog
Var failureNotice
Var moveFrom
Var moveTo
Var failedFile
Var moveErrors
Var failure
Var installedVersion
Var result
Var ownsPreviousFiles

!macro setInstallPaths
  StrCpy $updateDir "$INSTDIR\.coopanion-update"
  StrCpy $cleanupDir "$INSTDIR\.coopanion-update-cleanup"
  StrCpy $installLog "$INSTDIR\data\logs\installer.log"
  StrCpy $failureNotice "$INSTDIR\data\logs\last-update-error.txt"
!macroend

!macro waitForApp
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
  ${If} $0 == 603 ; the executable name is absent
    StrCpy $0 0
  ${Else}
    ; An update runs after the app began to quit: it exits within the updater's 10 s, plus 5 s to spare.
    StrCpy $1 0
    StrCpy $2 15000
    ${IfNot} ${isUpdated}
    ${AndIf} ${FileExists} "$INSTDIR\resources\app\app\installer-events.cjs"
      ; An app that takes --quit-for-installer is asked to quit: core-host.cjs stop() allows 65 s for
      ; extension work, 35 s to shut down and 5 s for a forced exit, plus 10 s to spare.
      StrCpy $1 1
      StrCpy $2 115000
    ${EndIf}
    System::Call 'kernel32::SetEnvironmentVariableW(w "COOPANION_INSTALL_EXE", w "$INSTDIR\${APP_EXECUTABLE_FILENAME}")'
    System::Call 'kernel32::SetEnvironmentVariableW(w "COOPANION_INSTALL_CLOSE", w r1)'
    System::Call 'kernel32::SetEnvironmentVariableW(w "COOPANION_INSTALL_WAIT_MS", w r2)'
    nsExec::Exec /TIMEOUT=125000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command \
      "try { $$watch = [Diagnostics.Stopwatch]::StartNew(); $$close = $$env:COOPANION_INSTALL_CLOSE -eq '1'; \
      do { \
        $$apps = Get-CimInstance Win32_Process -Filter 'Name=''${APP_EXECUTABLE_FILENAME}''' -ErrorAction Stop; \
        $$running = $$apps | Where-Object ExecutablePath -EQ $$env:COOPANION_INSTALL_EXE; \
        if (!$$running) { exit 0 }; \
        if ($$close) { Start-Process -FilePath $$env:COOPANION_INSTALL_EXE -ArgumentList '--quit-for-installer' -ErrorAction Stop; $$close = $$false }; \
        Start-Sleep -Milliseconds 500 \
      } while ($$watch.ElapsedMilliseconds -lt [int]$$env:COOPANION_INSTALL_WAIT_MS) } catch { exit 2 }; exit 1"`
    Pop $0
  ${EndIf}
!macroend

!include "ownership.nsh"

Function WriteFailure
  ClearErrors
  ${StdUtils.GetParentPath} $0 "$installLog"
  CreateDirectory "$0"
  FileOpen $0 "$installLog" a
  ${IfNot} ${Errors}
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    FileWrite $0 "$3-$2-$1 $5:$6:$7 version=${VERSION} exit=2 stage=$failure file=$failedFile result=$result$moveErrors$\r$\n"
    FileClose $0
  ${EndIf}
FunctionEnd

; A copied installation can carry another directory's pending notice. Only
; replace or remove a notice issued for this directory and this product.
Function CheckFailureNotice
  ClearErrors
  ${IfNot} ${FileExists} "$failureNotice"
    Return
  ${EndIf}
  FileOpen $0 "$failureNotice" r
  IfErrors foreign
  FileReadUTF16LE $0 $1
  FileReadUTF16LE $0 $2
  FileReadUTF16LE $0 $3
  FileSeek $0 0 CUR $4
  FileSeek $0 0 END $5
  FileClose $0
  ${If} $1 != "$INSTDIR$\r$\n"
  ${OrIf} $2 == ""
  ${OrIf} $4 <> $5
    Goto foreign
  ${EndIf}
  ${If} $3 S!= "${APP_ID}$\r$\n"
    !if "${APP_ID}" == "io.github.rtmhjx.tina-self-evolution"
      ; Before multiple products shipped only D wrote a two-line notice.
      ${IfThen} $3 != "" ${|} Goto foreign ${|}
    !else
      Goto foreign
    !endif
  ${EndIf}
  ClearErrors
  Return
foreign:
  SetErrors
FunctionEnd

Function RememberUpdateFailure
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
  ${AndIfNot} ${isForceRun}
    Call CheckFailureNotice
    ${IfThen} ${Errors} ${|} Return ${|}
    FileOpen $0 "$failureNotice" w
    ${IfNot} ${Errors}
      FileWriteUTF16LE /BOM $0 "$INSTDIR$\r$\n${VERSION}$\r$\n${APP_ID}$\r$\n"
      FileClose $0
    ${EndIf}
  ${EndIf}
FunctionEnd

Function ClearUpdateFailure
  Call CheckFailureNotice
  ${IfNot} ${Errors}
    Delete "$failureNotice"
  ${EndIf}
FunctionEnd

; MOVEFILE_WRITE_THROUGH without a cross-volume copy fallback. A failed move adds its source,
; relative to $INSTDIR, and the system error code to $moveErrors, which WriteFailure appends.
!macro moveChecked SOURCE DESTINATION
  System::Call 'kernel32::MoveFileExW(w "${SOURCE}", w "${DESTINATION}", i 8) i .r0 ?e'
  ${If} $0 == 0
    StrLen $0 "$INSTDIR\"
    StrCpy $0 "${SOURCE}" "" $0
    StrCpy $moveErrors "$moveErrors move=$0 error="
    Pop $0
    StrCpy $moveErrors "$moveErrors$0"
    SetErrors
    Return
  ${EndIf}
  Pop $0
!macroend

!macro moveEntry NAME
  ${If} ${FileExists} "$moveFrom\${NAME}"
    StrCpy $failedFile "${NAME}"
    ${If} $moveTo == "$updateDir\old"
    ${AndIf} $ownsPreviousFiles == 0
      SetErrors
      Return
    ${EndIf}
    !insertmacro moveChecked "$moveFrom\${NAME}" "$moveTo\${NAME}"
  ${EndIf}
!macroend

!macro moveProgramFile NAME
  !if "${NAME}" != "${APP_EXECUTABLE_FILENAME}"
    !insertmacro moveEntry "${NAME}"
  !endif
!macroend

Function MoveProgramFiles
  ClearErrors
  ; Hide the launch entry before moving dependencies and publish it last.
  ${If} $moveFrom == $INSTDIR
    !insertmacro moveEntry "${APP_EXECUTABLE_FILENAME}"
  ${EndIf}
  !insertmacro forProgramFiles moveProgramFile
  ${If} $moveTo == $INSTDIR
    !insertmacro moveEntry "${APP_EXECUTABLE_FILENAME}"
  ${EndIf}
  StrCpy $failedFile ""
FunctionEnd

!macro saveRecord NAME VALUE
  ClearErrors
  FileOpen $0 "$updateDir\${NAME}" w
  ${If} ${Errors}
    Return
  ${EndIf}
  FileWrite $0 "${VALUE}"
  FileClose $0
!macroend

Function MarkApply
  !insertmacro saveRecord "apply" "1"
FunctionEnd

Function MarkRestore
  !insertmacro saveRecord "restore" "1"
FunctionEnd

Function MarkCommit
  !insertmacro saveRecord "commit" "1"
FunctionEnd

Function SaveRegistration
  !insertmacro saveRecord "version" "${VERSION}"
  ${IfNot} ${isNoDesktopShortcut}
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 != $INSTDIR
    ${OrIfNot} ${FileExists} "$appExe"
      !insertmacro saveRecord "desktop" "1"
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

Function RegisterInstallation
  ClearErrors
  FileOpen $0 "$updateDir\version" r
  ${If} ${Errors}
    Return
  ${EndIf}
  FileRead $0 $installedVersion
  FileClose $0
  ${If} $installedVersion == ""
    SetErrors
    Return
  ${EndIf}
  !insertmacro registryAddInstallInfo
  WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" DisplayVersion "$installedVersion"
  WriteRegStr HKCU "${UNINSTALL_REGISTRY_KEY}" DisplayName "${PRODUCT_NAME} $installedVersion"
  ${If} ${FileExists} "$updateDir\desktop"
    SetOutPath "$INSTDIR"
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$appExe"
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
    ; The installation is complete without the shortcut when the desktop refuses it.
    ClearErrors
  ${EndIf}
FunctionEnd

!macro cleanRetired PREFIX
Function ${PREFIX}CleanRetired
  ClearErrors
  ${IfNot} ${FileExists} "$cleanupDir\*.*"
    Return
  ${EndIf}
  ${If} ${FileExists} "$cleanupDir\owned"
    ${If} ${FileExists} "$cleanupDir\new"
      RMDir /r "$cleanupDir\new"
    ${EndIf}
    ${If} ${FileExists} "$cleanupDir\old"
      RMDir /r "$cleanupDir\old"
    ${EndIf}
    Delete "$cleanupDir\payload.7z"
    Delete "$cleanupDir\apply"
    Delete "$cleanupDir\restore"
    Delete "$cleanupDir\commit"
    Delete "$cleanupDir\version"
    Delete "$cleanupDir\desktop"
    ${If} ${Errors}
      Return
    ${EndIf}
    Delete "$cleanupDir\owned"
  ${EndIf}
  RMDir "$cleanupDir"
FunctionEnd
!macroend

!insertmacro cleanRetired ""
!insertmacro cleanRetired "un."

Function RetireTransaction
  ; Deleting the markers and backups in place could resurrect a finished transaction.
  SetOutPath $TEMP
  !insertmacro moveChecked "$updateDir" "$cleanupDir"
  Call CleanRetired
  ClearErrors
FunctionEnd

; ${If} ${Errors} clears the error flag; the checks here set it again for the caller.
Function RecoverInstallation
  ClearErrors
  ${If} ${FileExists} "$updateDir\commit"
    Call RegisterInstallation
    ${If} ${Errors}
      Return
    ${EndIf}
  ${Else}
    ${If} ${FileExists} "$updateDir\apply"
    ${AndIfNot} ${FileExists} "$updateDir\restore"
      StrCpy $moveFrom "$INSTDIR"
      StrCpy $moveTo "$updateDir\new"
      Call MoveProgramFiles
      ${If} ${Errors}
        SetErrors
        Return
      ${EndIf}
      Call MarkRestore
      ${If} ${Errors}
        SetErrors
        Return
      ${EndIf}
    ${EndIf}
    StrCpy $moveFrom "$updateDir\old"
    StrCpy $moveTo "$INSTDIR"
    Call MoveProgramFiles
    ${If} ${Errors}
      SetErrors
      Return
    ${EndIf}
  ${EndIf}
  Call RetireTransaction
FunctionEnd

Function VerifyPayload
  ClearErrors
  FileOpen $0 "$updateDir\new\coopanion-payload.sha256" r
  ${If} ${Errors}
    StrCpy $failedFile "coopanion-payload.sha256"
    Return
  ${EndIf}

  ${Do}
    FileReadUTF16LE $0 $1
    ${If} ${Errors}
      StrCpy $failedFile "coopanion-payload.sha256"
      FileClose $0
      SetErrors
      Return
    ${EndIf}
    ${TrimNewLines} $1 $1
    ${IfThen} $1 == "END" ${|} ${ExitDo} ${|}
    StrCpy $2 $1 64
    StrCpy $failedFile $1 "" 65
    ${IfThen} $failedFile == "" ${|} Goto bad_payload ${|}
    ${StdUtils.HashFile} $3 "SHA2-256" "$updateDir\new\$failedFile"
    ${IfThen} $3 != $2 ${|} Goto bad_payload ${|}
  ${Loop}
  FileClose $0
  StrCpy $failedFile "resources\app\tina-product"
  !insertmacro readOwner "$updateDir\new\resources\app\tina-product" $0
  ${IfThen} $0 != "current" ${|} Goto unsafeDirectory ${|}
  StrCpy $failedFile ""
  ClearErrors
  Return

bad_payload:
  FileClose $0
unsafeDirectory:
  SetErrors
FunctionEnd

Function InstallPayload
  ; IdentifyInstallation has validated the active and retired transactions.
  ; Leave a data marker even when the application has not yet been launched.
  StrCpy $result "previous files untouched"
  StrCpy $failure "staging"
  ${If} $dataOwner == "missing"
    ClearErrors
    CreateDirectory "$INSTDIR\data"
    IfErrors failed
    !insertmacro writeOwner "$INSTDIR\data\.tina-product"
  ${EndIf}
  Call CleanRetired
  IfErrors failed
  ${If} $activeTransaction == 1
    StrCpy $failure "recover interrupted installation"
    !insertmacro waitForApp
    ${IfThen} $0 != 0 ${|} Goto incomplete ${|}
    Call RecoverInstallation
    IfErrors incomplete
    ; Recovery can complete either version or restore a fresh directory.
    Call IdentifyInstallation
    IfErrors incomplete
  ${EndIf}

  StrCpy $failure "staging"
  ClearErrors
  System::Call 'kernel32::CreateDirectoryW(w "$updateDir", p 0) i .r0'
  ${IfThen} $0 == 0 ${|} Goto failed ${|}
  !insertmacro writeOwner "$updateDir\owned"
  CreateDirectory "$updateDir\new"
  IfErrors rollback
  CreateDirectory "$updateDir\old"
  IfErrors rollback
  SetOutPath "$updateDir"
  SetOverwrite try
  !ifdef COMPRESS
    SetCompress off
  !endif
  !ifdef APP_ARM64
    File /oname=payload.7z "${APP_ARM64}"
  !else
    File /oname=payload.7z "${APP_64}"
  !endif
  !ifdef COMPRESS
    SetCompress "${COMPRESS}"
  !endif
  IfErrors rollback
  SetOutPath "$updateDir\new"
  Nsis7z::Extract "$updateDir\payload.7z"
  Delete "$updateDir\payload.7z"

  StrCpy $failure "verify extracted files"
  Call VerifyPayload
  IfErrors rollback
  ClearErrors
  WriteUninstaller "$updateDir\new\${UNINSTALL_FILENAME}"
  IfErrors rollback
  Call SaveRegistration
  IfErrors rollback

  StrCpy $failure "close ${PRODUCT_NAME}"
wait_for_app:
  !insertmacro waitForApp
  ${If} $0 != 0
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY wait_for_app
    Goto rollback
  ${EndIf}
  SetOutPath $TEMP
  StrCpy $failure "back up previous files"
  StrCpy $moveFrom "$INSTDIR"
  StrCpy $moveTo "$updateDir\old"
  Call MoveProgramFiles
  IfErrors rollback

  StrCpy $failure "apply new files"
  Call MarkApply
  IfErrors rollback
  StrCpy $moveFrom "$updateDir\new"
  StrCpy $moveTo "$INSTDIR"
  Call MoveProgramFiles
  IfErrors rollback
  StrCpy $failure "commit"
  Call MarkCommit
  IfErrors rollback
  StrCpy $failure "register installation"
  Call RegisterInstallation
  IfErrors incomplete
  Call RetireTransaction
  IfErrors incomplete

  Call ClearUpdateFailure
  ; Keep the base installer used for differential downloads.
  ${StdUtils.GetParentPath} $0 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  CreateDirectory "$0"
  System::Call 'kernel32::CopyFileW(w "$EXEPATH", w "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}", i 0)'
  ClearErrors
  Return

rollback:
  Push $failedFile
  Call RecoverInstallation
  Pop $failedFile
  IfErrors incomplete
  StrCpy $result "rollback complete"
  Goto failed

incomplete:
  StrCpy $result "recovery pending"
  Call WriteFailure
  Call RememberUpdateFailure
  ${If} ${isForceRun}
    MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND|MB_TOPMOST "$(installRecoveryNeeded)"
  ${Else}
    MessageBox MB_OK|MB_ICONSTOP "$(installRecoveryNeeded)" /SD IDOK
  ${EndIf}
  SetErrorLevel 2
  Abort

failed:
  Call WriteFailure
  Call RememberUpdateFailure
  ${If} ${isForceRun}
  ${AndIf} ${FileExists} "$appExe"
    Call StartInstalledApp
  ${EndIf}
  ${If} ${isForceRun}
    MessageBox MB_OK|MB_ICONSTOP|MB_SETFOREGROUND|MB_TOPMOST "$(installFailed)"
  ${Else}
    MessageBox MB_OK|MB_ICONSTOP "$(installFailed)" /SD IDOK
  ${EndIf}
  SetErrorLevel 2
  Abort
FunctionEnd
