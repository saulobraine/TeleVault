!macro customInstall
  ; Register TeleVault with the same provider GUID and root identity as the CfApi sidecar.
  ; WinRT Path requires a StorageFolder, so resolve the async operation in PowerShell 5.1.
  DetailPrint "Registering TeleVault Sync Root..."
  CreateDirectory "$APPDATA\TeleVault\SyncRoot"
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$ErrorActionPreference = ''Stop''; $$path = Join-Path $$env:APPDATA ''TeleVault\SyncRoot''; New-Item -ItemType Directory -Path $$path -Force | Out-Null; Add-Type -AssemblyName System.Runtime.WindowsRuntime; $$null = [Windows.Storage.StorageFolder,Windows.Storage,ContentType=WindowsRuntime]; $$null = [Windows.Storage.Provider.StorageProviderSyncRootInfo,Windows.Storage.Provider,ContentType=WindowsRuntime]; $$null = [Windows.Storage.Provider.StorageProviderSyncRootManager,Windows.Storage.Provider,ContentType=WindowsRuntime]; $$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $$id = ''TeleVault!'' + $$sid + ''!TeleVaultSyncRoot''; $$operation = [Windows.Storage.StorageFolder]::GetFolderFromPathAsync($$path); $$method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $$_.Name -eq ''AsTask'' -and $$_.IsGenericMethod -and $$_.GetGenericArguments().Count -eq 1 -and $$_.GetParameters().Count -eq 1 -and $$_.GetParameters()[0].ParameterType.IsGenericType -and $$_.GetParameters()[0].ParameterType.GetGenericTypeDefinition().FullName -eq ''Windows.Foundation.IAsyncOperation`1'' } | Select-Object -First 1; if ($$null -eq $$method) { throw ''WinRT AsTask(IAsyncOperation<T>) overload not found'' }; $$task = $$method.MakeGenericMethod([Windows.Storage.StorageFolder]).Invoke($$null, @($$operation)); $$task.Wait(); $$folder = $$task.Result; $$info = New-Object -TypeName Windows.Storage.Provider.StorageProviderSyncRootInfo; $$info.Id = $$id; $$info.ProviderId = [guid]''65a09e19-42fd-4a52-9b56-6e9fbab87c42''; $$info.DisplayNameResource = ''TeleVault''; $$info.IconResource = (Join-Path $$INSTDIR ''resources\assets\icon.ico'') + '',0''; $$info.HydrationPolicy = [Windows.Storage.Provider.StorageProviderHydrationPolicy]::Full; $$info.HydrationPolicyModifier = [Windows.Storage.Provider.StorageProviderHydrationPolicyModifier]::None; $$info.Version = ''1.0.0''; $$info.Path = $$folder; [Windows.Storage.Provider.StorageProviderSyncRootManager]::Register($$info)"'
  Pop $R0
  StrCmp $R0 "0" 0 syncroot_install_failed
  DetailPrint "Sync Root registration completed."
  Goto syncroot_install_done
syncroot_install_failed:
  DetailPrint "WARNING: Sync Root registration failed (exit code: $R0). See installer log."
syncroot_install_done:
!macroend

!macro customUnInstall
  ; Unregister the provider but preserve all SyncRoot contents to avoid deleting hydrated user data.
  ; Preserved placeholders may need the app reinstalled to hydrate after uninstall.
  DetailPrint "Unregistering TeleVault Sync Root; preserving user files and placeholders..."
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName System.Runtime.WindowsRuntime; $$null = [Windows.Storage.Provider.StorageProviderSyncRootManager,Windows.Storage.Provider,ContentType=WindowsRuntime]; $$id = ''TeleVault!'' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ''!TeleVaultSyncRoot''; try { [Windows.Storage.Provider.StorageProviderSyncRootManager]::Unregister($$id); exit 0 } catch { Write-Error $$_; exit 1 }"'
  Pop $R0
  StrCmp $R0 "0" 0 syncroot_uninstall_failed
  DetailPrint "Sync Root unregistered. User files and placeholders were preserved."
  Goto syncroot_uninstall_done
syncroot_uninstall_failed:
  DetailPrint "WARNING: Sync Root unregistration failed (exit code: $R0). See uninstaller log."
syncroot_uninstall_done:
!macroend
