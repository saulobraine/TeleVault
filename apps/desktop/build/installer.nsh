; NSIS custom hooks for TeleVault Shell Extension (HKCU only).
; Install mirrors ShellExtRegistrar.register (src/cfapi/shell-ext-registrar.ts);
; uninstall removes the same keys. Preserves all user files and AppData state.

!macro customInstall
  ; Only register when the shell extension DLL was actually deployed
  StrCpy $R0 "$INSTDIR\resources\vendor\televault-shellext\bin\televault_shellext.dll"
  IfFileExists $R0 0 televault_install_done

  ; Register deterministic COM CLSIDs per-user in HKCU
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000001}\InProcServer32" "" $R0
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000001}\InProcServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000002}\InProcServer32" "" $R0
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000002}\InProcServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000003}\InProcServer32" "" $R0
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000003}\InProcServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000004}\InProcServer32" "" $R0
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000004}\InProcServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000005}\InProcServer32" "" $R0
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000005}\InProcServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000006}\InProcServer32" "" $R0
  WriteRegStr HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000006}\InProcServer32" "ThreadingModel" "Apartment"

  ; Explorer context menu handlers
  WriteRegStr HKCU "Software\Classes\*\shellex\ContextMenuHandlers\TeleVault" "" "{A1B2C3D4-7E1E-4A01-9001-000000000001}"
  WriteRegStr HKCU "Software\Classes\Directory\shellex\ContextMenuHandlers\TeleVault" "" "{A1B2C3D4-7E1E-4A01-9001-000000000001}"

  ; Explorer icon overlay identifiers (two leading spaces set load priority, as in registrar)
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers\  TeleVaultSynced" "" "{A1B2C3D4-7E1E-4A01-9001-000000000003}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers\  TeleVaultSyncing" "" "{A1B2C3D4-7E1E-4A01-9001-000000000004}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers\  TeleVaultError" "" "{A1B2C3D4-7E1E-4A01-9001-000000000005}"

  ; SyncRootManager ThumbnailProvider/CustomStateHandler are NOT written here:
  ; the sidecar owns them under the canonical WinRT id TeleVault!<SID>!TeleVaultSyncRoot
  ; (StorageProviderSyncRootManager.Register on connect). Writing under a guessed
  ; TeleVault!default id only produced an orphan key Windows never reads.
  ; customUnInstall still cleans any legacy TeleVault!* SyncRootManager keys.

  televault_install_done:
!macroend

!macro customUnInstall
  ; Remove deterministic COM CLSIDs registered per-user in HKCU
  DeleteRegKey HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000001}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000002}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000003}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000004}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000005}"
  DeleteRegKey HKCU "Software\Classes\CLSID\{A1B2C3D4-7E1E-4A01-9001-000000000006}"

  ; Remove Explorer context menu handlers
  DeleteRegKey HKCU "Software\Classes\*\shellex\ContextMenuHandlers\TeleVault"
  DeleteRegKey HKCU "Software\Classes\Directory\shellex\ContextMenuHandlers\TeleVault"

  ; Remove Explorer icon overlay identifiers
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers\  TeleVaultSynced"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers\  TeleVaultSyncing"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\ShellIconOverlayIdentifiers\  TeleVaultError"

  ; Remove TeleVault SyncRootManager entries in HKCU without touching other providers
  StrCpy $0 0
  loop_sync_root_mgr:
    EnumRegKey $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager" $0
    StrCmp $1 "" done_sync_root_mgr
    StrCpy $2 $1 10
    StrCmp $2 "TeleVault!" 0 next_sync_root_mgr
      DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\$1"
      Goto loop_sync_root_mgr
    next_sync_root_mgr:
      IntOp $0 $0 + 1
      Goto loop_sync_root_mgr
  done_sync_root_mgr:
!macroend
