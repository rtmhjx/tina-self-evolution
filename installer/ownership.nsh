; The registry locates an installation. Only this directory's files establish ownership.
; Both install and uninstall call the same read-only checks before touching a target.
Var activeTransaction
Var hasProgramFiles
Var programOwner
Var dataOwner
Var transactionOwner

; A missing child is allowed. Unreadable paths and redirected directories are ambiguous.
!macro inspectPath PATH
  System::Call 'kernel32::GetFileAttributesW(w "${PATH}") i .r8 ?e'
  Pop $9
  ${If} $8 = -1
    ${If} $9 <> 2
    ${AndIf} $9 <> 3
      Goto unsafeDirectory
    ${EndIf}
  ${ElseIf} $8 & 0x400
    Goto unsafeDirectory
  ${EndIf}
!macroend

!macro inspectDirectory PATH
  !insertmacro inspectPath "${PATH}"
  ${If} $8 <> -1
    IntOp $9 $8 & 0x10
    ${IfThen} $9 = 0 ${|} Goto unsafeDirectory ${|}
  ${EndIf}
!macroend

; Match the entire ASCII application ID and LF, including the byte length.
!macro readOwner FILE RESULT
  !insertmacro inspectPath "${FILE}"
  StrCpy ${RESULT} "missing"
  ${If} $8 <> -1
    ClearErrors
    FileOpen $5 "${FILE}" r
    IfErrors unsafeDirectory
    FileSeek $5 0 END $6
    ${If} $6 = 0
      FileClose $5
      StrCpy ${RESULT} "empty"
    ${Else}
      FileSeek $5 0 SET
      FileRead $5 $7
      FileClose $5
      IfErrors unsafeDirectory
      StrLen $8 "${APP_ID}$\n"
      ${If} $6 <> $8
      ${OrIf} $7 S!= "${APP_ID}$\n"
        Goto unsafeDirectory
      ${EndIf}
      StrCpy ${RESULT} "current"
    ${EndIf}
  ${EndIf}
!macroend

!macro writeOwner FILE
  ClearErrors
  FileOpen $5 "${FILE}" w
  IfErrors failed
  FileWrite $5 "${APP_ID}$\n"
  FileClose $5
  IfErrors failed
!macroend

!macro inspectProgramFile NAME
  !insertmacro inspectPath "$INSTDIR\${NAME}"
  ${IfThen} $8 <> -1 ${|} StrCpy $hasProgramFiles 1 ${|}
!macroend

; A mixed directory can carry a valid data marker from one product and
; the program files of another. Never adopt or clean that directory.
!macro excludeSibling ROOT NAME
  !if "${PRODUCT_FILENAME}" != "${NAME}"
    !insertmacro inspectPath "${ROOT}\${NAME}.exe"
    ${IfThen} $8 <> -1 ${|} Goto unsafeDirectory ${|}
    !insertmacro inspectPath "${ROOT}\Uninstall ${NAME}.exe"
    ${IfThen} $8 <> -1 ${|} Goto unsafeDirectory ${|}
  !endif
!macroend

!macro programIdentity ROOT RESULT
  !insertmacro excludeSibling "${ROOT}" "Tina Self Evolution"
  !insertmacro excludeSibling "${ROOT}" "Tina Learning"
  !insertmacro excludeSibling "${ROOT}" "Tina Personal"
  !insertmacro inspectDirectory "${ROOT}\resources"
  !insertmacro inspectDirectory "${ROOT}\resources\app"
  !insertmacro readOwner "${ROOT}\resources\app\tina-product" ${RESULT}
  ${IfThen} ${RESULT} == "empty" ${|} Goto unsafeDirectory ${|}
!macroend

!macro inspectTransaction DIR PRESENT
  !insertmacro inspectDirectory "${DIR}"
  ${If} $8 <> -1
    !insertmacro readOwner "${DIR}\owned" $transactionOwner
    ${IfThen} $transactionOwner == "missing" ${|} Goto unsafeDirectory ${|}
    ${If} $transactionOwner == "empty"
      ; Old D installers left an empty transaction marker. A complete matching
      ; legacy installation must still be present to identify it.
      !if "${APP_ID}" == "io.github.rtmhjx.tina-self-evolution"
        ${If} $ownsPreviousFiles != 1
        ${OrIf} $programOwner != "missing"
          Goto unsafeDirectory
        ${EndIf}
      !else
        Goto unsafeDirectory
      !endif
    ${ElseIf} $dataOwner != "current"
      ; A new installer establishes data ownership before creating any
      ; transaction. A lone transaction marker must not adopt user data.
      Goto unsafeDirectory
    ${EndIf}
    !insertmacro inspectDirectory "${DIR}\old"
    !insertmacro programIdentity "${DIR}\old" $0
    !insertmacro inspectDirectory "${DIR}\new"
    !insertmacro programIdentity "${DIR}\new" $0
    StrCpy ${PRESENT} 1
  ${EndIf}
!macroend

!macro ownershipChecks PREFIX
Function ${PREFIX}IdentifyInstallation
  !insertmacro setInstallPaths
  StrCpy $activeTransaction 0
  StrCpy $ownsPreviousFiles 0
  StrCpy $hasProgramFiles 0
  StrCpy $dataOwner "missing"
  ${IfThen} $INSTDIR == "" ${|} Goto unsafeDirectory ${|}
  !insertmacro inspectDirectory "$INSTDIR"
  ${IfThen} $8 = -1 ${|} Goto safeDirectory ${|}
  System::Call 'shlwapi::PathIsDirectoryEmptyW(w "$INSTDIR") i .r0'
  ${IfThen} $0 <> 0 ${|} Goto safeDirectory ${|}

  !insertmacro forProgramFiles inspectProgramFile
  !insertmacro programIdentity "$INSTDIR" $programOwner
  !insertmacro inspectDirectory "$INSTDIR\data"
  !insertmacro inspectDirectory "$INSTDIR\data\logs"
  !insertmacro inspectPath "$installLog"
  !insertmacro inspectPath "$failureNotice"
  ; A standalone Core may have already claimed the nested deployment.
  !insertmacro inspectDirectory "$INSTDIR\data\home"
  !insertmacro inspectDirectory "$INSTDIR\data\home\companion"
  !insertmacro readOwner "$INSTDIR\data\home\companion\.tina-product" $0
  ${IfThen} $0 == "empty" ${|} Goto unsafeDirectory ${|}
  !insertmacro readOwner "$INSTDIR\data\.tina-product" $dataOwner
  ${IfThen} $dataOwner == "empty" ${|} Goto unsafeDirectory ${|}

  ; Portable copies lack the NSIS uninstaller. An unmarked release can only
  ; belong to the original product, with its complete Windows installation.
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${AndIf} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\app-update.yml"
  ${AndIf} ${FileExists} "$INSTDIR\resources\app\package.json"
  ${AndIf} ${FileExists} "$INSTDIR\resources\app\core\boot.ts"
    !if "${APP_ID}" != "io.github.rtmhjx.tina-self-evolution"
      ${IfThen} $programOwner != "current" ${|} Goto unsafeDirectory ${|}
    !endif
    StrCpy $ownsPreviousFiles 1
  ${EndIf}

  !insertmacro inspectTransaction "$cleanupDir" $1
  !insertmacro inspectTransaction "$updateDir" $activeTransaction
  ${IfThen} $activeTransaction == 1 ${|} Goto safeDirectory ${|}
  ${If} $ownsPreviousFiles == 1
    ; Only a confirmed old D program can adopt an existing unmarked data tree.
    ${If} $programOwner == "current"
    ${AndIf} $dataOwner != "current"
    ${AndIf} ${FileExists} "$INSTDIR\data\*.*"
      Goto unsafeDirectory
    ${EndIf}
    Goto safeDirectory
  ${EndIf}

  ; A previous uninstall can leave data and the user's own files, but cannot
  ; grant ownership of arbitrary program files occupying the same directory.
  ${If} $dataOwner != "current"
  ${OrIf} $hasProgramFiles != 0
    Goto unsafeDirectory
  ${EndIf}
safeDirectory:
  ClearErrors
  Return
unsafeDirectory:
  SetErrors
FunctionEnd
!macroend

!insertmacro ownershipChecks ""
!insertmacro ownershipChecks "un."
