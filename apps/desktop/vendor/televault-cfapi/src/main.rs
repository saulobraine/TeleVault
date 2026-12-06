#![cfg_attr(not(windows), allow(dead_code))]

//! Minimal, real Windows Cloud Files provider sidecar.
//! The process uses newline-delimited JSON on stdin/stdout. CfApi callbacks
//! perform an authenticated byte-range GET against the loopback DriveServer.

use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

#[derive(Default)]
struct RequestCancellationRegistry {
    requests: Mutex<HashMap<i64, Arc<AtomicBool>>>,
}

impl RequestCancellationRegistry {
    fn begin(&self, request_key: i64) -> Arc<AtomicBool> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Ok(mut requests) = self.requests.lock() {
            requests.insert(request_key, cancelled.clone());
        }
        cancelled
    }

    fn cancel(&self, request_key: i64) -> bool {
        let cancelled = match self.requests.lock() {
            Ok(requests) => requests.get(&request_key).cloned(),
            Err(_) => None,
        };
        let cancelled = match cancelled {
            Some(flag) => flag,
            None => return false,
        };
        cancelled.store(true, Ordering::Release);
        true
    }

    fn finish(&self, request_key: i64) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.remove(&request_key);
        }
    }
}

struct RequestCancellationGuard<'a> {
    registry: &'a RequestCancellationRegistry,
    request_key: i64,
}

impl Drop for RequestCancellationGuard<'_> {
    fn drop(&mut self) {
        self.registry.finish(self.request_key);
    }
}

fn windows_file_time(file_time: u64) -> i64 {
    file_time as i64
}

fn placeholder_file_attributes(is_directory: bool, file_attributes: u32, directory_attribute: u32) -> u32 {
    match is_directory {
        true => file_attributes | directory_attribute,
        false => file_attributes & !directory_attribute,
    }
}

fn placeholder_metadata(
    is_directory: bool,
    file_size: u64,
    file_attributes: u32,
    directory_attribute: u32,
) -> (u32, i64) {
    let attributes = placeholder_file_attributes(is_directory, file_attributes, directory_attribute);
    let file_size = match is_directory {
        true => 0,
        false => file_size as i64,
    };
    (attributes, file_size)
}

fn matches_windows_file_pattern(name: &str, pattern: &str) -> bool {
    if pattern.is_empty() || pattern == "*" { return true; }
    let name_characters = name.to_lowercase().chars().collect::<Vec<_>>();
    let pattern_characters = pattern.to_lowercase().chars().collect::<Vec<_>>();
    let mut name_index = 0;
    let mut pattern_index = 0;
    let mut last_star = None;
    let mut retry_name_index = 0;

    while name_index < name_characters.len() {
        let matches_character = pattern_index < pattern_characters.len()
            && (pattern_characters[pattern_index] == '?'
                || pattern_characters[pattern_index] == name_characters[name_index]);
        if matches_character {
            name_index += 1;
            pattern_index += 1;
            continue;
        }
        if pattern_index < pattern_characters.len() && pattern_characters[pattern_index] == '*' {
            last_star = Some(pattern_index);
            pattern_index += 1;
            retry_name_index = name_index;
            continue;
        }
        let star_index = match last_star {
            Some(star_index) => star_index,
            None => return false,
        };
        retry_name_index += 1;
        name_index = retry_name_index;
        pattern_index = star_index + 1;
    }

    while pattern_index < pattern_characters.len() && pattern_characters[pattern_index] == '*' {
        pattern_index += 1;
    }
    pattern_index == pattern_characters.len()
}

const CF_TRANSFER_ALIGNMENT: u64 = 4096;

/// Expand a requested Cloud Files range to the 4-KiB transfer alignment.
/// The final range may be shorter only when it ends at the logical EOF.
fn aligned_transfer_range(offset: i64, length: i64, file_size: i64) -> Result<(u64, u64), String> {
    if offset < 0 || length <= 0 || file_size <= 0 {
        return Err("FETCH_DATA range is empty or invalid".into());
    }
    let file_size = file_size as u64;
    let requested_start = offset as u64;
    if requested_start >= file_size {
        return Err("FETCH_DATA offset is at or beyond EOF".into());
    }

    let start = (requested_start / CF_TRANSFER_ALIGNMENT) * CF_TRANSFER_ALIGNMENT;
    let requested_end = requested_start.saturating_add(length as u64).min(file_size);
    if requested_end <= start {
        return Err("FETCH_DATA range does not overlap the file".into());
    }
    let rounded_end = requested_end
        .saturating_add(CF_TRANSFER_ALIGNMENT - 1)
        .checked_div(CF_TRANSFER_ALIGNMENT)
        .unwrap_or(0)
        .saturating_mul(CF_TRANSFER_ALIGNMENT)
        .min(file_size);
    let transfer_length = rounded_end.saturating_sub(start);
    if transfer_length == 0 {
        return Err("FETCH_DATA transfer range is empty".into());
    }
    Ok((start, transfer_length))
}

#[cfg(windows)]
mod cfapi {
    use super::*;
    use std::ffi::c_void;
    use std::path::{Component, Path, PathBuf};
    use std::ptr;
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::Foundation::{HANDLE, NTSTATUS, STATUS_CLOUD_FILE_UNSUCCESSFUL};
    use windows::Win32::Storage::CloudFilters::*;
    use windows::Win32::Storage::FileSystem::{FILE_BASIC_INFO, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL};

    struct CallbackConfig {
        root: PathBuf,
        base_url: String,
        token: String,
    }

    struct RegisteredRoot {
        connection: Option<CF_CONNECTION_KEY>,
        _config: Box<CallbackConfig>,
    }

    static REGISTERED: OnceLock<Mutex<Option<RegisteredRoot>>> = OnceLock::new();
    fn registered() -> &'static Mutex<Option<RegisteredRoot>> {
        REGISTERED.get_or_init(|| Mutex::new(None))
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn field_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
        value.get(key).and_then(Value::as_str).ok_or_else(|| format!("missing string field: {key}"))
    }

    const SYNC_ROOT_IDENTITY: &[u8] = b"TeleVaultSyncRoot";

    fn existing_sync_root(path: &[u16]) -> Option<(String, Vec<u8>)> {
        let buffer_bytes = std::mem::size_of::<CF_SYNC_ROOT_STANDARD_INFO>() + 64 * 1024;
        let mut buffer = vec![0u64; buffer_bytes.div_ceil(std::mem::size_of::<u64>())];
        let buffer_len = (buffer.len() * std::mem::size_of::<u64>()) as u32;
        let result = unsafe {
            CfGetSyncRootInfoByPath(
                PCWSTR::from_raw(path.as_ptr()),
                CF_SYNC_ROOT_INFO_STANDARD,
                buffer.as_mut_ptr().cast(),
                buffer_len,
                None,
            )
        };
        if result.is_err() { return None; }
        let info = unsafe { &*buffer.as_ptr().cast::<CF_SYNC_ROOT_STANDARD_INFO>() };
        let name_len = info.ProviderName.iter().position(|c| *c == 0).unwrap_or(info.ProviderName.len());
        let provider_name = String::from_utf16_lossy(&info.ProviderName[..name_len]);
        let identity_len = info.SyncRootIdentityLength as usize;
        let identity_start = std::mem::offset_of!(CF_SYNC_ROOT_STANDARD_INFO, SyncRootIdentity);
        let bytes = buffer_len as usize;
        if identity_len > bytes.saturating_sub(identity_start) { return None; }
        let identity_ptr = unsafe { (buffer.as_ptr().cast::<u8>()).add(identity_start) };
        let identity = unsafe { std::slice::from_raw_parts(identity_ptr, identity_len) }.to_vec();
        Some((provider_name, identity))
    }

    fn register(cmd: &Value) -> Result<Value, String> {
        let root = PathBuf::from(field_string(cmd, "path")?);
        let base_url = field_string(cmd, "driveServerUrl")?.trim_end_matches('/').to_owned();
        let token = field_string(cmd, "token")?.to_owned();
        let icon_resource = field_string(cmd, "iconResource")?.to_owned();
        validate_local_url(&base_url)?;
        std::fs::create_dir_all(&root).map_err(|e| format!("create SyncRoot: {e}"))?;

        let mut current = registered().lock().map_err(|_| "registration lock poisoned")?;
        if current.is_some() {
            return Err("a SyncRoot is already registered in this sidecar".into());
        }

        let provider_name = wide("TeleVault");
        let provider_version = wide(field_string(cmd, "version").unwrap_or("1.0.0"));
        let root_identity = b"TeleVaultSyncRoot";
        let mut registration = CF_SYNC_REGISTRATION::default();
        registration.StructSize = std::mem::size_of::<CF_SYNC_REGISTRATION>() as u32;
        registration.ProviderName = PCWSTR::from_raw(provider_name.as_ptr());
        registration.ProviderVersion = PCWSTR::from_raw(provider_version.as_ptr());
        registration.SyncRootIdentity = root_identity.as_ptr().cast();
        registration.SyncRootIdentityLength = root_identity.len() as u32;
        registration.ProviderId = GUID::from_u128(0x65a09e19_42fd_4a52_9b56_6e9fbab87c42);
        let policies = CF_SYNC_POLICIES {
            StructSize: std::mem::size_of::<CF_SYNC_POLICIES>() as u32,
            Hydration: CF_HYDRATION_POLICY { Primary: CF_HYDRATION_POLICY_FULL, Modifier: CF_HYDRATION_POLICY_MODIFIER(0) },
            Population: CF_POPULATION_POLICY { Primary: CF_POPULATION_POLICY_PARTIAL, Modifier: CF_POPULATION_POLICY_MODIFIER(0) },
            // TRACK_ALL: the shell itself now maintains the in-sync flag from
            // creation time and attributes. Without a policy the check mark had
            // no source of truth and stayed whatever the placeholder said at
            // creation - which is why every file looked synced.
            InSync: CF_INSYNC_POLICY(
                CF_INSYNC_POLICY_TRACK_FILE_CREATION_TIME.0
                    | CF_INSYNC_POLICY_TRACK_FILE_LAST_WRITE_TIME.0
                    | CF_INSYNC_POLICY_TRACK_FILE_READONLY_ATTRIBUTE.0
                    | CF_INSYNC_POLICY_TRACK_DIRECTORY_CREATION_TIME.0,
            ),
            HardLink: CF_HARDLINK_POLICY(0),
            PlaceholderManagement: CF_PLACEHOLDER_MANAGEMENT_POLICY(0),
        };
        let root_wide = wide(&root.to_string_lossy());
        let register_flags = match existing_sync_root(&root_wide) {
            Some((provider, identity)) => {
                if provider != "TeleVault" && provider != "TeleVaultSyncRoot" && identity != SYNC_ROOT_IDENTITY {
                    return Err(format!("SyncRoot path is already registered by another provider ({provider})"));
                }
                // This lookup is CFAPI-specific; a WinRT SyncRootManager entry may
                // not be discoverable here. Use UPDATE only for a confirmed CFAPI root.
                CF_REGISTER_FLAG_UPDATE
            }
            None => CF_REGISTER_FLAGS(0),
        };
        unsafe {
            CfRegisterSyncRoot(PCWSTR::from_raw(root_wide.as_ptr()), &registration, &policies, register_flags)
                .map_err(|e| format!("CfRegisterSyncRoot: {e}"))?;
        }

        // CfRegisterSyncRoot alone makes the folder a CFAPI root, but the shell
        // does not list it in the Explorer sidebar: that listing comes from the
        // WinRT StorageProviderSyncRootManager, which only installer.nsh touches.
        // A path with the CFAPI root and no WinRT entry is exactly what the user
        // saw - the folder exists, the sidebar does not. Register both.
        register_winrt_sync_root(&root.to_string_lossy(), &icon_resource);

        // Every callback the shell can invoke. Registering only FETCH_DATA left
        // the others unhandled: "Liberar espaço" did nothing, and deletes/renames
        // never completed because nobody acknowledged them.
        let callbacks = [
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_FETCH_DATA, Callback: Some(fetch_data) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_VALIDATE_DATA, Callback: Some(validate_data) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS, Callback: Some(fetch_placeholders) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_CANCEL_FETCH_PLACEHOLDERS, Callback: Some(cancel_fetch_placeholders) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, Callback: Some(cancel_fetch_data) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_DEHYDRATE, Callback: Some(notify_dehydrate) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_DELETE, Callback: Some(notify_delete) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NOTIFY_RENAME, Callback: Some(notify_rename) },
            CF_CALLBACK_REGISTRATION { Type: CF_CALLBACK_TYPE_NONE, Callback: None },
        ];
        let config = Box::new(CallbackConfig { root: root.clone(), base_url, token });
        let callback_context = (&*config as *const CallbackConfig).cast::<c_void>();
        let connection = unsafe {
            match CfConnectSyncRoot(PCWSTR::from_raw(root_wide.as_ptr()), callbacks.as_ptr(), Some(callback_context), CF_CONNECT_FLAGS(0)) {
                Ok(key) => key,
                Err(e) => return Err(format!("CfConnectSyncRoot: {e}")),
            }
        };
        *current = Some(RegisteredRoot { connection: Some(connection), _config: config });
        Ok(json!({ "registered": true, "path": root }))
    }

    /// Registers the WinRT entry that puts the folder in the Explorer sidebar.
    ///
    /// This is the step the installer performs, and the one the runtime never
    /// repeated: CfRegisterSyncRoot creates the CFAPI root, while the sidebar
    /// listing is maintained by StorageProviderSyncRootManager. Doing it from
    /// the sidecar keeps a repaired or moved SyncRoot working without
    /// reinstalling. Failure is logged, never fatal: the CFAPI root above is
    /// already usable for hydration.
    fn register_winrt_sync_root(root_path: &str, icon_resource: &str) {
        use std::process::Command;

        let script = String::from(
            "$ErrorActionPreference='Stop'; \
             Add-Type -AssemblyName System.Runtime.WindowsRuntime; \
             $null=[Windows.Storage.StorageFolder,Windows.Storage,ContentType=WindowsRuntime]; \
             $null=[Windows.Storage.Provider.StorageProviderSyncRootInfo,Windows.Storage.Provider,ContentType=WindowsRuntime]; \
             $null=[Windows.Storage.Provider.StorageProviderSyncRootManager,Windows.Storage.Provider,ContentType=WindowsRuntime]; \
             $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; \
             $id='TeleVault!'+$sid+'!TeleVaultSyncRoot'; \
             $op=[Windows.Storage.StorageFolder]::GetFolderFromPathAsync('__ROOT__'); \
             $m=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.IsGenericType -and $_.GetParameters()[0].ParameterType.GetGenericTypeDefinition().FullName -eq 'Windows.Foundation.IAsyncOperation`1' } | Select-Object -First 1; \
             $t=$m.MakeGenericMethod([Windows.Storage.StorageFolder]).Invoke($null,@($op)); $t.Wait(); $folder=$t.Result; \
             $i=New-Object -TypeName Windows.Storage.Provider.StorageProviderSyncRootInfo; \
             $i.Id=$id; \
             $i.ProviderId=[guid]'65a09e19-42fd-4a52-9b56-6e9fbab87c42'; \
             $i.DisplayNameResource='TeleVault'; \
             $i.IconResource=$env:TELEVAULT_ICON_RESOURCE; \
             $i.HydrationPolicy=[Windows.Storage.Provider.StorageProviderHydrationPolicy]::Full; \
             $i.HydrationPolicyModifier=[Windows.Storage.Provider.StorageProviderHydrationPolicyModifier]::None; \
             $i.Version='1.0.0'; \
             $i.Path=$folder; \
             [Windows.Storage.Provider.StorageProviderSyncRootManager]::Register($i)",
        )
        .replace("__ROOT__", &root_path.replace('\\', "\\\\"));

        match Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &script])
            .env("TELEVAULT_ICON_RESOURCE", icon_resource)
            .output()
        {
            Ok(out) if out.status.success() => {}
            Ok(out) => eprintln!(
                "WinRT sync root registration failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
            Err(e) => eprintln!("WinRT sync root registration could not run: {e}"),
        }
    }

    fn disconnect() -> Result<Value, String> {
        let mut current = registered().lock().map_err(|_| "registration lock poisoned")?;
        if let Some(root) = current.as_mut() {
            if let Some(connection) = root.connection.take() {
                if let Err(error) = unsafe { CfDisconnectSyncRoot(connection) } {
                    root.connection = Some(connection);
                    return Err(format!("CfDisconnectSyncRoot: {error}"));
                }
            }
            // Registration is persistent and owned by installer/explicit removal;
            // app shutdown only disconnects callbacks, it must not unregister it.
            current.take();
        }
        Ok(json!({ "connected": false }))
    }

    fn query_sync_root(cmd: &Value) -> Result<Value, String> {
        let path = wide(field_string(cmd, "path")?);
        match existing_sync_root(&path) {
            Some((provider, identity)) => Ok(json!({
                "registered": true,
                "provider": provider,
                "identityMatches": identity == SYNC_ROOT_IDENTITY,
            })),
            None => Ok(json!({ "registered": false })),
        }
    }

    fn remove_sync_root(cmd: &Value) -> Result<Value, String> {
        let root_path = PathBuf::from(field_string(cmd, "path")?);
        let root_wide = wide(&root_path.to_string_lossy());
        let existing = existing_sync_root(&root_wide);
        if let Some((provider, identity)) = existing {
            if provider != "TeleVault" && provider != "TeleVaultSyncRoot" && identity != SYNC_ROOT_IDENTITY {
                return Err(format!("refusing to unregister a root owned by another provider ({provider})"));
            }
        } else {
            return Ok(json!({ "removed": false }));
        }
        let mut current = registered().lock().map_err(|_| "registration lock poisoned")?;
        if let Some(root) = current.as_mut() {
            if root._config.root != root_path {
                return Err("refusing to unregister a different active SyncRoot".into());
            }
            if let Some(connection) = root.connection.take() {
                if let Err(error) = unsafe { CfDisconnectSyncRoot(connection) } {
                    root.connection = Some(connection);
                    return Err(format!("CfDisconnectSyncRoot: {error}"));
                }
            }
        }
        unsafe {
            CfUnregisterSyncRoot(PCWSTR::from_raw(root_wide.as_ptr()))
                .map_err(|e| format!("CfUnregisterSyncRoot: {e}"))?;
        }
        current.take();
        Ok(json!({ "removed": true }))
    }

    fn relative_path(root: &Path, rel: &str) -> Result<(PathBuf, String), String> {
        let rel_path = Path::new(rel.trim_start_matches(['/', '\\']));
        if rel_path.as_os_str().is_empty() || rel_path.components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err("placeholder path must be a non-empty relative path without dot segments".into());
        }
        let full = root.join(rel_path);
        let parent = full.parent().ok_or("placeholder has no parent")?.to_path_buf();
        let name = full.file_name().ok_or("placeholder has no filename")?.to_string_lossy().into_owned();
        Ok((parent, name))
    }

    fn create_placeholder(cmd: &Value) -> Result<Value, String> {        let current = registered().lock().map_err(|_| "registration lock poisoned")?;
        let root = current.as_ref().ok_or("SyncRoot is not registered")?;
        let rel = field_string(cmd, "path")?;
        let size = cmd.get("size").and_then(Value::as_u64).ok_or("missing placeholder size")?;
        let (parent, name) = relative_path(&root._config.root, rel)?;
        std::fs::create_dir_all(&parent).map_err(|e| format!("create placeholder parent: {e}"))?;
        let parent_wide = wide(&parent.to_string_lossy());
        let name_wide = wide(&name);
        // File identity is the canonical WebDAV path, consumed by FETCH_DATA.
        let identity = rel.replace('\\', "/");
        let identity_bytes = identity.as_bytes();
        let metadata = CF_FS_METADATA {
            BasicInfo: FILE_BASIC_INFO { FileAttributes: FILE_ATTRIBUTE_NORMAL.0, ..Default::default() },
            FileSize: size as i64,
        };
        let mut item = CF_PLACEHOLDER_CREATE_INFO {
            RelativeFileName: PCWSTR::from_raw(name_wide.as_ptr()),
            FsMetadata: metadata,
            FileIdentity: identity_bytes.as_ptr().cast(),
            FileIdentityLength: identity_bytes.len() as u32,
            // NOT CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC: these files live only
            // on Telegram. Marking them IN_SYNC at creation painted a green check
            // on files that were never downloaded, which is the icon bug the user
            // sees. The in-sync flag is promoted by CfSetInSyncState after a
            // hydrate actually lands the bytes locally.
            Flags: CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE,
            ..Default::default()
        };
        let mut processed = 0u32;
        unsafe {
            CfCreatePlaceholders(PCWSTR::from_raw(parent_wide.as_ptr()), std::slice::from_mut(&mut item), CF_CREATE_FLAG_NONE, Some(&mut processed))
                .map_err(|e| format!("CfCreatePlaceholders: {e}"))?;
        }
        if item.Result.is_err() {
            return Err(format!("CfCreatePlaceholders item failed: {:?}", item.Result));
        }
        Ok(json!({ "created": true, "path": rel, "processed": processed }))
    }

    /// Builds a CF_OPERATION_INFO for acknowledging a callback.
    unsafe fn ack_info(info: &CF_CALLBACK_INFO, op_type: CF_OPERATION_TYPE) -> CF_OPERATION_INFO {
        CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: op_type,
            ConnectionKey: info.ConnectionKey,
            TransferKey: info.TransferKey,
            CorrelationVector: info.CorrelationVector,
            SyncStatus: std::ptr::null(),
            RequestKey: info.RequestKey,
        }
    }

    unsafe fn param_size<T>() -> u32 {
        (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous) + std::mem::size_of::<T>()) as u32
    }

    /// "Liberar espaço": Windows asks the provider to free the local copy.
    /// Without this callback the menu item exists and does nothing.
    unsafe extern "system" fn notify_dehydrate(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() { return; }
            let info = &*info;
            let mut operation = ack_info(info, CF_OPERATION_TYPE_ACK_DEHYDRATE);
            // ACK_DEHYDRATE echoes the placeholder identity back to the shell.
            // The identity is whatever the core library handed us for the file.
            let identity = if info.FileIdentity.is_null() || info.FileIdentityLength == 0 {
                None
            } else {
                Some(info.FileIdentity)
            };
            let mut parameters = CF_OPERATION_PARAMETERS {
                ParamSize: param_size::<CF_OPERATION_PARAMETERS_0_5>(),
                Anonymous: CF_OPERATION_PARAMETERS_0 {
                    AckDehydrate: CF_OPERATION_PARAMETERS_0_5 {
                        Flags: CF_OPERATION_ACK_DEHYDRATE_FLAG_NONE,
                        // STATUS_SUCCESS: the provider accepts; the placeholder
                        // keeps its identity and can be re-hydrated later.
                        CompletionStatus: NTSTATUS(0),
                        FileIdentity: identity.unwrap_or(std::ptr::null()),
                        FileIdentityLength: if identity.is_some() { info.FileIdentityLength } else { 0 },
                    },
                },
            };
            if let Err(e) = CfExecute(&mut operation, &mut parameters) {
                eprintln!("CfExecute ACK_DEHYDRATE failed: {e}");
            }
        });
    }

    /// The user deleted a placeholder: acknowledge so the shell can finish.
    unsafe extern "system" fn notify_delete(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() { return; }
            let info = &*info;
            let mut operation = ack_info(info, CF_OPERATION_TYPE_ACK_DELETE);
            let mut parameters = CF_OPERATION_PARAMETERS {
                ParamSize: param_size::<CF_OPERATION_PARAMETERS_0_7>(),
                Anonymous: CF_OPERATION_PARAMETERS_0 {
                    AckDelete: CF_OPERATION_PARAMETERS_0_7 {
                        Flags: CF_OPERATION_ACK_DELETE_FLAG_NONE,
                        CompletionStatus: NTSTATUS(0),
                    },
                },
            };
            if let Err(e) = CfExecute(&mut operation, &mut parameters) {
                eprintln!("CfExecute ACK_DELETE failed: {e}");
            }
        });
    }

    /// The user renamed a placeholder: acknowledge the move.
    unsafe extern "system" fn notify_rename(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() { return; }
            let info = &*info;
            let mut operation = ack_info(info, CF_OPERATION_TYPE_ACK_RENAME);
            let mut parameters = CF_OPERATION_PARAMETERS {
                ParamSize: param_size::<CF_OPERATION_PARAMETERS_0_6>(),
                Anonymous: CF_OPERATION_PARAMETERS_0 {
                    AckRename: CF_OPERATION_PARAMETERS_0_6 {
                        Flags: CF_OPERATION_ACK_RENAME_FLAG_NONE,
                        CompletionStatus: NTSTATUS(0),
                    },
                },
            };
            if let Err(e) = CfExecute(&mut operation, &mut parameters) {
                eprintln!("CfExecute ACK_RENAME failed: {e}");
            }
        });
    }

    static ACTIVE_PLACEHOLDER_FETCHES: OnceLock<RequestCancellationRegistry> = OnceLock::new();

    fn active_placeholder_fetches() -> &'static RequestCancellationRegistry {
        ACTIVE_PLACEHOLDER_FETCHES.get_or_init(RequestCancellationRegistry::default)
    }

    struct PlaceholderEntry {
        name: Vec<u16>,
        identity: Vec<u8>,
        metadata: CF_FS_METADATA,
    }

    /// The shell no longer needs this directory listing. No response is expected.
    unsafe extern "system" fn cancel_fetch_placeholders(
        info: *const CF_CALLBACK_INFO,
        _params: *const CF_CALLBACK_PARAMETERS,
    ) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() { return; }
            let info = &*info;
            active_placeholder_fetches().cancel(info.RequestKey);
        });
    }

    /// The shell asks for the directory listing of placeholders. With
    /// POPULATION_POLICY_PARTIAL the provider owns that listing: without this
    /// callback the folder shows as empty even though CfCreatePlaceholders
    /// reported success for every item.
    ///
    /// We answer from the registered root by walking one level of the requested
    /// directory and emitting CF_PLACEHOLDER_CREATE_INFO entries.
    unsafe extern "system" fn fetch_placeholders(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() || params.is_null() { return; }
            let info = &*info;
            let params = &*params;
            let cancellation_registry = active_placeholder_fetches();
            let cancelled = cancellation_registry.begin(info.RequestKey);
            let _request = RequestCancellationGuard {
                registry: cancellation_registry,
                request_key: info.RequestKey,
            };
            // The shell may request a Windows wildcard pattern such as "*.jpg"
            // or "report?.txt"; null and empty patterns mean everything.
            let pattern = if params.Anonymous.FetchPlaceholders.Pattern.is_null() {
                String::new()
            } else {
                params.Anonymous.FetchPlaceholders.Pattern.to_string().unwrap_or_default()
            };
            let pattern = pattern.trim();
            let current = match registered().lock() {
                Ok(c) => c,
                Err(_) => return,
            };
            let root = match current.as_ref() {
                Some(r) => r._config.root.clone(),
                None => return,
            };
            drop(current);

            // Which directory is being listed? The pattern is a glob relative to
            // the requested directory; the directory itself comes from FileIdentity.
            let dir_rel = if info.FileIdentity.is_null() || info.FileIdentityLength == 0 {
                String::new()
            } else {
                let bytes = std::slice::from_raw_parts(info.FileIdentity.cast::<u8>(), info.FileIdentityLength as usize);
                String::from_utf8_lossy(bytes).replace('/', "\\")
            };
            let dir = if dir_rel.is_empty() { root.clone() } else { root.join(&dir_rel) };
            let entries = match std::fs::read_dir(&dir) {
                Ok(e) => e,
                Err(_) => return,
            };

            use std::os::windows::fs::MetadataExt;
            let mut items: Vec<PlaceholderEntry> = Vec::new();
            for entry in entries {
                if cancelled.load(Ordering::Acquire) { return; }
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(_) => continue,
                };
                let name = entry.file_name();
                let meta = match entry.metadata() {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                let name_str = name.to_string_lossy();
                if !matches_windows_file_pattern(&name_str, pattern) {
                    continue;
                }
                let rel = if dir_rel.is_empty() { name_str.to_string() }
                          else { format!("{}{}{}", dir_rel, "\\", name_str) };
                let (attributes, size) = placeholder_metadata(
                    meta.is_dir(),
                    meta.len(),
                    meta.file_attributes(),
                    FILE_ATTRIBUTE_DIRECTORY.0,
                );
                let basic_info = FILE_BASIC_INFO {
                    CreationTime: windows_file_time(meta.creation_time()),
                    LastAccessTime: windows_file_time(meta.last_access_time()),
                    LastWriteTime: windows_file_time(meta.last_write_time()),
                    FileAttributes: attributes,
                    ..Default::default()
                };
                items.push(PlaceholderEntry {
                    name: wide(&name_str),
                    identity: rel.replace('\\', "/").into_bytes(),
                    metadata: CF_FS_METADATA { BasicInfo: basic_info, FileSize: size },
                });
            }
            if items.is_empty() { return; }

            // CF_PLACEHOLDER_CREATE_INFO holds non-owning pointers, so the backing
            // buffers must outlive the call. Keep them in the vectors above.
            let mut infos: Vec<CF_PLACEHOLDER_CREATE_INFO> = Vec::with_capacity(items.len());
            for entry in &items {
                if cancelled.load(Ordering::Acquire) { return; }
                let item = CF_PLACEHOLDER_CREATE_INFO {
                    RelativeFileName: PCWSTR::from_raw(entry.name.as_ptr()),
                    FsMetadata: entry.metadata,
                    FileIdentity: entry.identity.as_ptr().cast(),
                    FileIdentityLength: entry.identity.len() as u32,
                    Flags: CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE,
                    ..Default::default()
                };
                infos.push(item);
            }

            if cancelled.load(Ordering::Acquire) { return; }
            let mut operation = ack_info(info, CF_OPERATION_TYPE_TRANSFER_PLACEHOLDERS);
            let mut parameters = CF_OPERATION_PARAMETERS {
                ParamSize: param_size::<CF_OPERATION_PARAMETERS_0_4>(),
                Anonymous: CF_OPERATION_PARAMETERS_0 {
                    TransferPlaceholders: CF_OPERATION_PARAMETERS_0_4 {
                        Flags: CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_NONE,
                        CompletionStatus: NTSTATUS(0),
                        PlaceholderTotalCount: infos.len() as i64,
                        PlaceholderArray: infos.as_mut_ptr(),
                        PlaceholderCount: infos.len() as u32,
                        EntriesProcessed: 0,
                    },
                },
            };
            if let Err(e) = CfExecute(&mut operation, &mut parameters) {
                eprintln!("CfExecute TRANSFER_PLACEHOLDERS failed: {e}");
            }
        });
    }

    /// The shell asked whether a placeholder still matches its remote source
    /// before hydrating it. We answer by checking the remote size through the
    /// loopback DriveServer: if it changed, hydration restarts with fresh
    /// metadata instead of writing bytes that belong to an older version.
    unsafe extern "system" fn validate_data(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() || params.is_null() { return; }
            let info = &*info;
            let params = &*params;
            let validate = params.Anonymous.ValidateData;
            // Only the explicit "rehydrate now" path needs a decision; an
            // on-demand read proceeds with what the placeholder already has.
            if validate.Flags.0 & CF_CALLBACK_VALIDATE_DATA_FLAG_EXPLICIT_HYDRATION.0 == 0 {
                return;
            }

            let identity = if info.FileIdentity.is_null() || info.FileIdentityLength == 0 {
                None
            } else {
                let bytes = std::slice::from_raw_parts(info.FileIdentity.cast::<u8>(), info.FileIdentityLength as usize);
                std::str::from_utf8(bytes).ok().map(str::to_owned)
            };
            let remote_path = match identity {
                Some(p) => p,
                None => return,
            };

            let current = match registered().lock() {
                Ok(c) => c,
                Err(_) => return,
            };
            let (base_url, token) = match current.as_ref() {
                Some(r) => (r._config.base_url.clone(), r._config.token.clone()),
                None => return,
            };
            drop(current);

            // Ask for a single byte: enough to learn the total size from the
            // Content-Range header, cheap enough to do on every rehydrate.
            let remote_size = probe_remote_size(&base_url, &token, &remote_path);
            let local_size = info.FileSize.max(0) as u64;
            let changed = matches!(remote_size, Some(size) if size != local_size);

            let mut operation = ack_info(info, if changed {
                CF_OPERATION_TYPE_RESTART_HYDRATION
            } else {
                CF_OPERATION_TYPE_ACK_DATA
            });

            if changed {
                // Restart with the remote's current size so the transfer that
                // follows uses the right boundaries.
                let metadata = CF_FS_METADATA {
                    BasicInfo: FILE_BASIC_INFO { FileAttributes: FILE_ATTRIBUTE_NORMAL.0, ..Default::default() },
                    FileSize: remote_size.unwrap_or(local_size) as i64,
                };
                let mut params = CF_OPERATION_PARAMETERS {
                    ParamSize: param_size::<CF_OPERATION_PARAMETERS_0_3>(),
                    Anonymous: CF_OPERATION_PARAMETERS_0 {
                        RestartHydration: CF_OPERATION_PARAMETERS_0_3 {
                            Flags: CF_OPERATION_RESTART_HYDRATION_FLAG_NONE,
                            FsMetadata: &metadata,
                            FileIdentity: info.FileIdentity,
                            FileIdentityLength: info.FileIdentityLength,
                        },
                    },
                };
                if let Err(e) = CfExecute(&mut operation, &mut params) {
                    eprintln!("CfExecute RESTART_HYDRATION failed: {e}");
                }
            } else {
                let length = validate.RequiredLength.max(0);
                let mut params = CF_OPERATION_PARAMETERS {
                    ParamSize: param_size::<CF_OPERATION_PARAMETERS_0_2>(),
                    Anonymous: CF_OPERATION_PARAMETERS_0 {
                        AckData: CF_OPERATION_PARAMETERS_0_2 {
                            Flags: CF_OPERATION_ACK_DATA_FLAG_NONE,
                            CompletionStatus: NTSTATUS(0),
                            Offset: validate.RequiredFileOffset,
                            Length: length,
                        },
                    },
                };
                if let Err(e) = CfExecute(&mut operation, &mut params) {
                    eprintln!("CfExecute ACK_DATA failed: {e}");
                }
            }
        });
    }

    /// Reads a file's total size from the DriveServer with a 1-byte Range.
    fn probe_remote_size(base_url: &str, token: &str, remote_path: &str) -> Option<u64> {
        let authority = base_url.strip_prefix("http://")?;
        let (host_port, _) = authority.split_once('/').unwrap_or((authority, ""));
        let (host, port) = host_port.rsplit_once(':')?;
        let port: u16 = port.parse().ok()?;
        let address = (host.trim_matches(['[', ']']), port).to_socket_addrs().ok()?.next()?;
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5)).ok()?;
        stream.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
        let uri = encode_path(remote_path);
        write!(
            stream,
            "GET {uri} HTTP/1.1\r\nHost: {host_port}\r\nAuthorization: Bearer {token}\r\nRange: bytes=0-0\r\nConnection: close\r\n\r\n"
        ).ok()?;
        let mut response = Vec::new();
        stream.read_to_end(&mut response).ok()?;
        let split = response.windows(4).position(|w| w == b"\r\n\r\n")?;
        let headers = std::str::from_utf8(&response[..split]).ok()?;
        // 206 carries Content-Range: bytes 0-0/<total>
        for line in headers.lines() {
            let lower = line.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("content-range:") {
                let total = rest.rsplit('/').next()?.trim();
                return total.parse::<u64>().ok();
            }
        }
        None
    }

    /// Windows cancelled an in-flight fetch. The worker checks the flag this sets
    /// while it streams, so a cancel stops the read instead of arriving after
    /// the whole body has been downloaded and nobody will read it.
    unsafe extern "system" fn cancel_fetch_data(info: *const CF_CALLBACK_INFO, _params: *const CF_CALLBACK_PARAMETERS) {
        let _ = std::panic::catch_unwind(|| unsafe {
            if info.is_null() { return; }
            let info = &*info;
            if let Ok(map) = active_fetches().lock() {
                if let Some(flag) = map.get(&info.RequestKey) {
                    flag.store(true, std::sync::atomic::Ordering::Release);
                }
            }
        });
    }

    unsafe extern "system" fn fetch_data(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) {
        // The shell calls this on its own thread and expects a prompt return.
        // Fetching the range inline blocked that thread for the whole download,
        // which froze Explorer on large files. Hand the request to a worker and
        // return immediately; the worker answers the shell when bytes arrive.
        if info.is_null() || params.is_null() { return; }
        match unsafe { build_fetch_job(info, params) } {
            Some(job) => {
                if queue_fetch(job).is_err() {
                    // No worker: answer with a failure the shell understands
                    // instead of leaving the read hanging forever.
                    let result = std::panic::catch_unwind(|| unsafe { complete_fetch_fallback(&*info) });
                    if let Err(payload) = result {
                        eprintln!("FETCH_DATA fallback panic: {}", panic_text(payload));
                    }
                }
            }
            None => {
                let result = std::panic::catch_unwind(|| unsafe { complete_fetch_fallback(&*info) });
                if let Err(payload) = result {
                    eprintln!("FETCH_DATA fallback panic: {}", panic_text(payload));
                }
            }
        }
    }

    /// One fetch request, detached from the callback memory lifetime.
    struct FetchJob {
        path: Option<String>,
        range: Option<(u64, u64)>,
        file_size: i64,
        connection_key: CF_CONNECTION_KEY,
        transfer_key: i64,
        correlation_vector: *const windows::Win32::System::CorrelationVector::CORRELATION_VECTOR,
        request_key: i64,
        base_url: String,
        token: String,
        /// Set by CANCEL_FETCH_DATA; the worker checks it while streaming.
        cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    // The raw pointers are opaque handles the shell owns for the request's life.
    unsafe impl Send for FetchJob {}

    /// In-flight requests keyed by the shell's RequestKey, so a cancel can find
    /// the transfer it refers to.
    static ACTIVE_FETCHES: OnceLock<Mutex<std::collections::HashMap<i64, std::sync::Arc<std::sync::atomic::AtomicBool>>>> = OnceLock::new();
    fn active_fetches() -> &'static Mutex<std::collections::HashMap<i64, std::sync::Arc<std::sync::atomic::AtomicBool>>> {
        ACTIVE_FETCHES.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
    }

    /// Copies everything the worker needs out of the callback structures.
    unsafe fn build_fetch_job(info: *const CF_CALLBACK_INFO, params: *const CF_CALLBACK_PARAMETERS) -> Option<FetchJob> {
        let info = unsafe { &*info };
        let params = unsafe { &*params };
        let fetch = unsafe { params.Anonymous.FetchData };
        let path = if info.FileIdentity.is_null() || info.FileIdentityLength == 0 {
            None
        } else {
            let bytes = unsafe { std::slice::from_raw_parts(info.FileIdentity.cast::<u8>(), info.FileIdentityLength as usize) };
            std::str::from_utf8(bytes).ok().map(str::to_owned)
        };
        let runtime = unsafe { &*(info.CallbackContext.cast::<CallbackConfig>()) };
        Some(FetchJob {
            path,
            range: aligned_transfer_range(fetch.RequiredFileOffset, fetch.RequiredLength, info.FileSize).ok(),
            file_size: info.FileSize,
            connection_key: info.ConnectionKey,
            transfer_key: info.TransferKey,
            correlation_vector: info.CorrelationVector,
            request_key: info.RequestKey,
            base_url: runtime.base_url.clone(),
            token: runtime.token.clone(),
            cancelled: {
                let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                if let Ok(mut map) = active_fetches().lock() {
                    map.insert(info.RequestKey, flag.clone());
                }
                flag
            },
        })
    }

    static FETCH_TX: OnceLock<Mutex<std::sync::mpsc::Sender<FetchJob>>> = OnceLock::new();

    fn queue_fetch(job: FetchJob) -> Result<(), ()> {
        let tx = FETCH_TX.get_or_init(|| {
            let (tx, rx) = std::sync::mpsc::channel::<FetchJob>();
            std::thread::spawn(move || {
                while let Ok(job) = rx.recv() {
                    let result = std::panic::catch_unwind(|| unsafe { run_fetch_job(job) });
                    if let Err(payload) = result {
                        eprintln!("FETCH_DATA worker panic: {}", panic_text(payload));
                    }
                }
            });
            Mutex::new(tx)
        });
        match tx.lock() {
            Ok(guard) => guard.send(job).map_err(|_| ()),
            Err(_) => Err(()),
        }
    }

    /// Performs the range GET and answers the shell from the worker thread.
    unsafe fn run_fetch_job(job: FetchJob) {
        let result = match (job.path.as_deref(), job.range) {
            (Some(path), Some((start, length))) => {
                let end = start.saturating_add(length).saturating_sub(1);
                drive_range_get_cancellable(&job.base_url, &job.token, path, start, end, &job.cancelled)
                    .map(|bytes| (start, bytes))
            }
            _ => Err("FETCH_DATA range is empty or invalid".to_owned()),
        };

        // Finished one way or the other: a later cancel must not find this entry.
        if let Ok(mut map) = active_fetches().lock() {
            map.remove(&job.request_key);
        }

        let (offset, bytes, status, transfer_length) = match result {
            Ok((offset, bytes)) => {
                let length = bytes.len() as i64;
                (offset, bytes, NTSTATUS(0), length)
            }
            Err(error) => {
                eprintln!("FETCH_DATA failed: {error}");
                let fallback = aligned_transfer_range(0, 1, job.file_size)
                    .unwrap_or((0, (job.file_size.max(0) as u64).min(CF_TRANSFER_ALIGNMENT)));
                (fallback.0, Vec::new(), STATUS_CLOUD_FILE_UNSUCCESSFUL, fallback.1 as i64)
            }
        };
        unsafe { execute_transfer(job.connection_key, job.transfer_key, job.correlation_vector, job.request_key, offset, &bytes, status, transfer_length) };
    }

    /// Immediate failure answer when the worker queue is unavailable.
    unsafe fn complete_fetch_fallback(info: &CF_CALLBACK_INFO) {
        let fallback = aligned_transfer_range(0, 1, info.FileSize)
            .unwrap_or((0, (info.FileSize.max(0) as u64).min(CF_TRANSFER_ALIGNMENT)));
        unsafe { execute_transfer(info.ConnectionKey, info.TransferKey, info.CorrelationVector, info.RequestKey, fallback.0, &[], STATUS_CLOUD_FILE_UNSUCCESSFUL, fallback.1 as i64) };
    }

    /// Single place that answers the shell with a data transfer result.
    unsafe fn execute_transfer(
        connection_key: CF_CONNECTION_KEY,
        transfer_key: i64,
        correlation_vector: *const windows::Win32::System::CorrelationVector::CORRELATION_VECTOR,
        request_key: i64,
        offset: u64,
        bytes: &[u8],
        status: NTSTATUS,
        transfer_length: i64,
    ) {
        let mut operation = CF_OPERATION_INFO {
            StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
            Type: CF_OPERATION_TYPE_TRANSFER_DATA,
            ConnectionKey: connection_key,
            TransferKey: transfer_key,
            CorrelationVector: correlation_vector,
            SyncStatus: ptr::null(),
            RequestKey: request_key,
        };
        let transfer = CF_OPERATION_PARAMETERS_0_0 {
            Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
            CompletionStatus: status,
            Buffer: if bytes.is_empty() { ptr::null() } else { bytes.as_ptr().cast() },
            Offset: offset as i64,
            Length: transfer_length,
        };
        let mut parameters = CF_OPERATION_PARAMETERS {
            ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous)
                + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_0>()) as u32,
            Anonymous: CF_OPERATION_PARAMETERS_0 { TransferData: transfer },
        };
        if let Err(error) = unsafe { CfExecute(&mut operation, &mut parameters) } {
            eprintln!("CfExecute TRANSFER_DATA failed: {error}");
        }
    }

    fn panic_text(value: Box<dyn std::any::Any + Send>) -> String {
        value.downcast_ref::<&str>().map(|s| s.to_string())
            .or_else(|| value.downcast_ref::<String>().cloned()).unwrap_or_else(|| "unknown panic".into())
    }

    /// Open a placeholder by SyncRoot-relative path. Everything that mutates a
    /// placeholder's state goes through a real file handle, never the path alone.
    fn open_placeholder(root: &Path, rel: &str) -> Result<(std::fs::File, PathBuf), String> {
        let rel_path = Path::new(rel.trim_start_matches(['/', '\\']));
        if rel_path.as_os_str().is_empty()
            || rel_path.components().any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err("placeholder path must be a non-empty relative path without dot segments".into());
        }
        let full = root.join(rel_path);
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&full)
            .map_err(|e| format!("open placeholder {}: {e}", full.display()))?;
        Ok((file, full))
    }

    /// CF_IN_SYNC_STATE_IN_SYNC = 1, NOT_IN_SYNC = 2 (cldapi.h).
    fn set_in_sync_state(cmd: &Value) -> Result<Value, String> {
        use std::os::windows::io::AsRawHandle;
        let current = registered().lock().map_err(|_| "registration lock poisoned")?;
        let root = current.as_ref().ok_or("SyncRoot is not registered")?;
        let rel = field_string(cmd, "path")?;
        let state = cmd.get("state").and_then(Value::as_u64).ok_or("missing in-sync state")?;
        let insync_state = match state {
            1 => CF_IN_SYNC_STATE_IN_SYNC,
            2 => CF_IN_SYNC_STATE_NOT_IN_SYNC,
            other => return Err(format!("invalid in-sync state: {other}")),
        };
        let (file, _) = open_placeholder(&root._config.root, rel)?;
        let handle = HANDLE(file.as_raw_handle());
        unsafe {
            CfSetInSyncState(handle, insync_state, CF_SET_IN_SYNC_FLAG_NONE, None)
                .map_err(|e| format!("CfSetInSyncState: {e}"))?;
        }
        Ok(json!({ "inSyncState": state, "path": rel }))
    }

    /// Pin state: CF_PIN_STATE_PINNED = 1, UNPINNED = 2, EXCLUDED = 3, INHERIT = 4.
    fn set_pin_state(cmd: &Value) -> Result<Value, String> {
        use std::os::windows::io::AsRawHandle;
        let current = registered().lock().map_err(|_| "registration lock poisoned")?;
        let root = current.as_ref().ok_or("SyncRoot is not registered")?;
        let rel = field_string(cmd, "path")?;
        let state = field_string(cmd, "pinState")?;
        let pin = match state {
            "pinned" => CF_PIN_STATE_PINNED,
            "unpinned" => CF_PIN_STATE_UNPINNED,
            "excluded" => CF_PIN_STATE_EXCLUDED,
            "inherit" => CF_PIN_STATE_INHERIT,
            other => return Err(format!("invalid pin state: {other}")),
        };
        let (file, _) = open_placeholder(&root._config.root, rel)?;
        let handle = HANDLE(file.as_raw_handle());
        unsafe {
            CfSetPinState(handle, pin, CF_SET_PIN_FLAG_NONE, None)
                .map_err(|e| format!("CfSetPinState: {e}"))?;
        }
        Ok(json!({ "pinState": state, "path": rel }))
    }

    /// "Sempre manter neste dispositivo": mark pinned and pull every byte locally.
    fn hydrate_placeholder(cmd: &Value) -> Result<Value, String> {
        use std::os::windows::io::AsRawHandle;
        let current = registered().lock().map_err(|_| "registration lock poisoned")?;
        let root = current.as_ref().ok_or("SyncRoot is not registered")?;
        let rel = field_string(cmd, "path")?;
        let (file, _) = open_placeholder(&root._config.root, rel)?;
        let handle = HANDLE(file.as_raw_handle());
        let size = file.metadata().map_err(|e| format!("stat placeholder: {e}"))?.len() as i64;
        unsafe {
            CfSetPinState(handle, CF_PIN_STATE_PINNED, CF_SET_PIN_FLAG_NONE, None)
                .map_err(|e| format!("CfSetPinState: {e}"))?;
            CfHydratePlaceholder(handle, 0, size, CF_HYDRATE_FLAG_NONE, None)
                .map_err(|e| format!("CfHydratePlaceholder: {e}"))?;
        }
        Ok(json!({ "hydrated": true, "path": rel, "size": size }))
    }

    /// "Liberar espaço": unpin and dehydrate; the placeholder keeps its range source.
    fn dehydrate_placeholder(cmd: &Value) -> Result<Value, String> {
        use std::os::windows::io::AsRawHandle;
        const ERROR_CLOUD_FILE_NOT_IN_SYNC: i32 = 0x8007_0179u32 as i32;
        let current = registered().lock().map_err(|_| "registration lock poisoned")?;
        let root = current.as_ref().ok_or("SyncRoot is not registered")?;
        let rel = field_string(cmd, "path")?;
        let (file, _) = open_placeholder(&root._config.root, rel)?;
        let handle = HANDLE(file.as_raw_handle());
        let size = file.metadata().map_err(|e| format!("stat placeholder: {e}"))?.len() as i64;
        unsafe {
            CfSetPinState(handle, CF_PIN_STATE_UNPINNED, CF_SET_PIN_FLAG_NONE, None)
                .map_err(|e| format!("CfSetPinState: {e}"))?;
            if let Err(e) = CfDehydratePlaceholder(handle, 0, size, CF_DEHYDRATE_FLAG_NONE, None) {
                // Dehydrating a file with unsynced local changes would discard them;
                // Windows refuses, and so do we — but say so in plain terms.
                if e.code().0 == ERROR_CLOUD_FILE_NOT_IN_SYNC {
                    return Err(
                        "Não é possível liberar espaço: o arquivo tem alterações locais ainda não enviadas ao Telegram."
                            .into(),
                    );
                }
                return Err(format!("CfDehydratePlaceholder: {e}"));
            }
        }
        Ok(json!({ "dehydrated": true, "path": rel }))
    }

    pub(super) fn command(cmd: &Value) -> Result<Value, String> {
        match field_string(cmd, "action")? {
            "registerSyncRoot" => register(cmd),
            "disconnectSyncRoot" | "unregisterSyncRoot" => disconnect(),
            "querySyncRootRegistration" => query_sync_root(cmd),
            "removeSyncRoot" => remove_sync_root(cmd),
            "createPlaceholder" => create_placeholder(cmd),
            "setInSyncState" => set_in_sync_state(cmd),
            "setPinState" | "pin" | "unpin" => set_pin_state(cmd),
            "hydratePlaceholder" | "pinFile" => hydrate_placeholder(cmd),
            "dehydratePlaceholder" | "dehydrate" => dehydrate_placeholder(cmd),
            _ => Err("unsupported sidecar action".into()),
        }
    }

    /// Range GET that aborts as soon as the shell cancels the request. Reads in
    /// 64 KiB windows so a cancel lands promptly instead of after the full body.
    fn drive_range_get_cancellable(
        base_url: &str,
        token: &str,
        remote_path: &str,
        start: u64,
        end: u64,
        cancelled: &std::sync::atomic::AtomicBool,
    ) -> Result<Vec<u8>, String> {
        use std::io::Read as _;
        use std::sync::atomic::Ordering;

        let authority = base_url.strip_prefix("http://").ok_or("DriveServer URL must use http on loopback")?;
        let (host_port, _) = authority.split_once('/').unwrap_or((authority, ""));
        let (host, port) = host_port.rsplit_once(':').ok_or("DriveServer URL must include an explicit port")?;
        let port: u16 = port.parse().map_err(|_| "invalid DriveServer port")?;
        if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") { return Err("DriveServer must bind to loopback".into()); }
        let address = (host.trim_matches(['[', ']']), port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("DriveServer loopback did not resolve")?;
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(10)).map_err(|e| format!("connect DriveServer: {e}"))?;
        stream.set_read_timeout(Some(Duration::from_secs(30))).map_err(|e| e.to_string())?;
        stream.set_write_timeout(Some(Duration::from_secs(10))).map_err(|e| e.to_string())?;
        let uri = encode_path(remote_path);
        write!(
            stream,
            "GET {uri} HTTP/1.1\r\nHost: {host_port}\r\nAuthorization: Bearer {token}\r\nRange: bytes={start}-{end}\r\nConnection: close\r\n\r\n"
        )
        .map_err(|e| e.to_string())?;

        let mut response = Vec::new();
        let mut buf = [0u8; 64 * 1024];
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Err("FETCH_DATA cancelado".to_owned());
            }
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => response.extend_from_slice(&buf[..n]),
                // A slow server is not a cancel: retry until bytes or the flag.
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => continue,
                Err(e) => return Err(format!("read DriveServer response: {e}")),
            }
        }

        let split = response.windows(4).position(|w| w == b"\r\n\r\n").ok_or("invalid HTTP response from DriveServer")?;
        let headers = std::str::from_utf8(&response[..split]).map_err(|e| e.to_string())?;
        let status = headers.lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|s| s.parse::<u16>().ok()).ok_or("invalid HTTP status")?;
        if status != 206 { return Err(format!("DriveServer Range GET returned HTTP {status}, expected 206")); }
        let body = response.split_off(split + 4);
        let expected = end.saturating_sub(start) + 1;
        if body.len() as u64 != expected { return Err(format!("DriveServer returned {} bytes, expected {expected}", body.len())); }
        Ok(body)
    }


    pub(super) fn encode_path(path: &str) -> String {
        let mut out = String::new();
        for byte in path.replace('\\', "/").bytes() {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~') {
                out.push(byte as char);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
        if out.starts_with('/') { out } else { format!("/{out}") }
    }

    fn validate_local_url(url: &str) -> Result<(), String> {
        let authority = url.strip_prefix("http://").ok_or("DriveServer URL must use http")?.split('/').next().unwrap_or("");
        let host = authority.rsplit_once(':').map(|(h, _)| h).unwrap_or(authority);
        if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") { return Err("DriveServer URL must target loopback".into()); }
        Ok(())
    }
}

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(out, "{}", json!({ "ready": true, "version": env!("CARGO_PKG_VERSION") }));
    let _ = out.flush();

    for line in io::stdin().lock().lines() {
        let line = match line { Ok(line) => line, Err(error) => { eprintln!("stdin read failed: {error}"); break; } };
        if line.trim().is_empty() { continue; }
        let cmd: Value = match serde_json::from_str(&line) {
            Ok(cmd) => cmd,
            Err(error) => {
                let _ = writeln!(out, "{}", json!({ "ok": false, "error": format!("invalid JSON: {error}") }));
                let _ = out.flush();
                continue;
            }
        };
        let id = cmd.get("id").cloned().unwrap_or(Value::Null);
        #[cfg(windows)]
        let result = cfapi::command(&cmd);
        #[cfg(not(windows))]
        let result: Result<Value, String> = Err("CfApi sidecar can only run on Windows".into());
        let response = match result {
            Ok(value) => json!({ "id": id, "ok": true, "result": value }),
            Err(error) => json!({ "id": id, "ok": false, "error": error }),
        };
        let _ = writeln!(out, "{response}");
        let _ = out.flush();
    }
    #[cfg(windows)]
    let _ = cfapi::command(&json!({ "action": "disconnectSyncRoot" }));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn expands_transfer_range_to_4k_boundaries() {
        let (offset, length) = aligned_transfer_range(5000, 100, 40_000).unwrap();
        assert_eq!((offset, length), (4096, 4096));
        assert_eq!(offset % CF_TRANSFER_ALIGNMENT, 0);
        assert_eq!(length % CF_TRANSFER_ALIGNMENT, 0);
    }

    #[test]
    fn clamps_transfer_range_at_eof_and_allows_short_final_chunk() {
        let (offset, length) = aligned_transfer_range(8192, 4096, 10_000).unwrap();
        assert_eq!((offset, length), (8192, 1808));
        assert_eq!(offset + length, 10_000);
    }

    #[test]
    fn rejects_empty_or_beyond_eof_fetches() {
        assert!(aligned_transfer_range(0, 0, 4096).is_err());
        assert!(aligned_transfer_range(4096, 1, 4096).is_err());
    }

    #[test]
    fn percent_encodes_each_path_segment_but_preserves_slashes() {
        #[cfg(windows)]
        assert_eq!(cfapi::encode_path("/My folder/á.txt"), "/My%20folder/%C3%A1.txt");
    }

    #[test]
    fn cancel_fetch_placeholders_marks_only_the_matching_request() {
        let requests = RequestCancellationRegistry::default();
        let first = requests.begin(10);
        let second = requests.begin(20);

        assert!(requests.cancel(10));
        assert!(first.load(Ordering::Acquire));
        assert!(!second.load(Ordering::Acquire));
        assert!(!requests.cancel(99));
    }

    #[test]
    fn fetch_placeholders_matches_standard_windows_wildcards_case_insensitively() {
        assert!(matches_windows_file_pattern("photo.JPG", "*.jpg"));
        assert!(matches_windows_file_pattern("report1.txt", "report?.txt"));
        assert!(!matches_windows_file_pattern("report12.txt", "report?.txt"));
        assert!(matches_windows_file_pattern("readme", ""));
    }

    #[test]
    fn fetch_placeholders_marks_directories_as_directories_with_zero_size() {
        assert_eq!(placeholder_metadata(true, 4096, 0x02, 0x10), (0x12, 0));
        assert_eq!(placeholder_metadata(false, 4096, 0x12, 0x10), (0x02, 4096));
    }

    #[test]
    fn fetch_placeholders_preserves_metadata_attributes_and_file_times() {
        let directory_attribute = 0x10;
        assert_eq!(placeholder_file_attributes(true, 0x02, directory_attribute), 0x12);
        assert_eq!(placeholder_file_attributes(false, 0x12, directory_attribute), 0x02);
        assert_eq!(windows_file_time(132_223_104_000_000_000), 132_223_104_000_000_000);
    }
}
