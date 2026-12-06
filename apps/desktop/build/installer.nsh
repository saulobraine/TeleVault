; NSIS custom uninstall hook for TeleVault Shell Extension (HKCU only).
; Preserves all user files and AppData state.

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
