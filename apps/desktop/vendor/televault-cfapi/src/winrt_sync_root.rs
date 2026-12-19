//! Native WinRT registration for Windows Explorer Cloud Provider sidebar integration.
//! Replaces powershell.exe spawning with direct Windows.Storage.Provider WinRT APIs.

#[cfg(windows)]
use windows::core::{GUID, HSTRING, PWSTR};
#[cfg(windows)]
use windows::Storage::Provider::{
    StorageProviderHardlinkPolicy, StorageProviderHydrationPolicy,
    StorageProviderHydrationPolicyModifier, StorageProviderInSyncPolicy,
    StorageProviderItemPropertyDefinition, StorageProviderPopulationPolicy,
    StorageProviderSyncRootInfo, StorageProviderSyncRootManager,
};
#[cfg(windows)]
use windows::Storage::StorageFolder;
#[cfg(windows)]
use windows::Storage::Streams::{DataWriter, IBuffer};
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
#[cfg(windows)]
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
#[cfg(windows)]
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
#[cfg(windows)]
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
#[cfg(windows)]
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

/// Fixed GUID shared between CFAPI registration and WinRT `StorageProviderSyncRootInfo`.
#[cfg(windows)]
pub const PROVIDER_GUID: GUID = GUID::from_u128(0x65a09e19_42fd_4a52_9b56_6e9fbab87c42);

/// Configuration required to register TeleVault in `StorageProviderSyncRootManager`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WinrtSyncRootConfig {
    pub root_path: String,
    pub display_name: String,
    pub icon_resource: String,
    pub version: String,
    pub identity: Vec<u8>,
    pub thumbnail_provider_clsid: String,
    pub custom_state_handler_clsid: String,
}

/// Property definition metadata exposed in Explorer for TeleVault status badges.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ItemPropertyDefinitionSpec {
    pub id: i32,
    pub display_name_resource: String,
}

/// Builds the canonical `StorageProviderSyncRootInfo.Id` from a Windows user SID.
pub fn build_sync_root_id(user_sid: &str) -> Result<String, String> {
    let trimmed = user_sid.trim();
    if trimmed.is_empty() {
        return Err("user SID cannot be empty".into());
    }
    Ok(format!("TeleVault!{trimmed}!TeleVaultSyncRoot"))
}

/// Registry values Explorer reads under the real SyncRootManager id:
    /// (subkey, value name, value). Empty CLSIDs are skipped.
    pub fn sync_root_shell_values(
        sync_root_id: &str,
        thumbnail_provider_clsid: &str,
        custom_state_handler_clsid: &str,
    ) -> Vec<(String, String, String)> {
        let subkey = format!(
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\{sync_root_id}"
        );
        let mut values = Vec::new();
        if !thumbnail_provider_clsid.is_empty() {
            values.push((
                subkey.clone(),
                "ThumbnailProvider".to_string(),
                thumbnail_provider_clsid.to_string(),
            ));
        }
        if !custom_state_handler_clsid.is_empty() {
            values.push((
                subkey,
                "CustomStateHandler".to_string(),
                custom_state_handler_clsid.to_string(),
            ));
        }
        values
    }

#[cfg(windows)]
fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn write_hkcu_string(subkey: &str, name: &str, value: &str) -> Result<(), String> {
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    let subkey_wide = wide_null(subkey);
    let name_wide = wide_null(name);
    let mut value_wide: Vec<u16> = value.encode_utf16().collect();
    value_wide.push(0);
    let value_bytes: Vec<u8> = value_wide.iter().flat_map(|unit| unit.to_le_bytes()).collect();
    unsafe {
        let mut key = HKEY::default();
        let status = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            windows::core::PCWSTR::from_raw(subkey_wide.as_ptr()),
            Some(0),
            windows::core::PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut key,
            None,
        );
        if status.0 != 0 {
            return Err(format!("RegCreateKeyExW {subkey}: {}", status.0));
        }
        let set_status = RegSetValueExW(
            key,
            windows::core::PCWSTR::from_raw(name_wide.as_ptr()),
            Some(0),
            REG_SZ,
            Some(&value_bytes[..]),
        );
        let _ = RegCloseKey(key);
        if set_status.0 != 0 {
            return Err(format!("RegSetValueExW {subkey}: {}", set_status.0));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn write_sync_root_shell_values(values: &[(String, String, String)]) -> Result<(), String> {
    for (subkey, name, value) in values {
        write_hkcu_string(subkey, name, value)?;
    }
    Ok(())
}

/// Returns the default custom item property definitions registered for TeleVault.
pub fn default_item_property_definitions() -> Vec<ItemPropertyDefinitionSpec> {
    vec![ItemPropertyDefinitionSpec {
        id: 1,
        display_name_resource: "Estado TeleVault".to_string(),
    }]
}

#[cfg(windows)]
struct OwnedWin32Handle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedWin32Handle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn current_user_sid() -> Result<String, String> {
    let mut raw_token = HANDLE::default();
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_token)
            .map_err(|e| format!("OpenProcessToken: {e}"))?;
    }
    let token = OwnedWin32Handle(raw_token);

    let mut needed_len = 0u32;
    let _ = unsafe { GetTokenInformation(token.0, TokenUser, None, 0, &mut needed_len) };
    if needed_len == 0 {
        return Err("GetTokenInformation returned zero length".into());
    }

    let mut buffer = vec![0u8; needed_len as usize];
    unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            needed_len,
            &mut needed_len,
        )
        .map_err(|e| format!("GetTokenInformation: {e}"))?;
    }

    let token_user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
    let mut sid_wide = PWSTR::null();
    unsafe {
        ConvertSidToStringSidW(token_user.User.Sid, &mut sid_wide)
            .map_err(|e| format!("ConvertSidToStringSidW: {e}"))?;
    }
    let sid_text = unsafe { sid_wide.to_string() }.map_err(|e| format!("SID UTF-16: {e}"));
    unsafe {
        let _ = LocalFree(Some(HLOCAL(sid_wide.0.cast())));
    }
    sid_text
}

#[cfg(windows)]
fn init_winrt_mta() -> Result<(), String> {
    const RPC_E_CHANGED_MODE: i32 = 0x8001_0106_u32 as i32;
    match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
        Ok(()) => Ok(()),
        Err(err) if err.code().0 == RPC_E_CHANGED_MODE => Ok(()),
        Err(err) => Err(format!("RoInitialize: {err}")),
    }
}

#[cfg(windows)]
fn build_context_buffer(identity: &[u8]) -> Result<IBuffer, String> {
    let writer = DataWriter::new().map_err(|e| format!("DataWriter::new: {e}"))?;
    writer
        .WriteBytes(identity)
        .map_err(|e| format!("DataWriter::WriteBytes: {e}"))?;
    writer
        .DetachBuffer()
        .map_err(|e| format!("DataWriter::DetachBuffer: {e}"))
}

#[cfg(windows)]
fn normalize_windows_path(raw: &str) -> String {
    let replaced = raw.trim().replace('/', "\\");
    if replaced.len() > 3 && replaced.ends_with('\\') {
        replaced.trim_end_matches('\\').to_string()
    } else {
        replaced
    }
}

#[cfg(windows)]
fn normalize_icon_resource(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return r"%SystemRoot%\System32\shell32.dll,0".to_string();
    }
    trimmed.replace('/', "\\")
}

#[cfg(windows)]
fn apply_policies(info: &StorageProviderSyncRootInfo) -> Result<(), String> {
    info.SetHydrationPolicy(StorageProviderHydrationPolicy::Full)
        .map_err(|e| format!("SetHydrationPolicy: {e}"))?;
    info.SetHydrationPolicyModifier(StorageProviderHydrationPolicyModifier::AutoDehydrationAllowed)
        .map_err(|e| format!("SetHydrationPolicyModifier: {e}"))?;
    // WinRT StorageProviderPopulationPolicy only defines Full (1) and AlwaysFull (2);
    // partial on-demand directory listing is governed by CfRegisterSyncRoot(CF_POPULATION_POLICY_PARTIAL).
    info.SetPopulationPolicy(StorageProviderPopulationPolicy::Full)
        .map_err(|e| format!("SetPopulationPolicy: {e}"))?;
    info.SetInSyncPolicy(
        StorageProviderInSyncPolicy::FileCreationTime
            | StorageProviderInSyncPolicy::FileLastWriteTime
            | StorageProviderInSyncPolicy::FileReadOnlyAttribute
            | StorageProviderInSyncPolicy::DirectoryCreationTime,
    )
    .map_err(|e| format!("SetInSyncPolicy: {e}"))?;
    info.SetHardlinkPolicy(StorageProviderHardlinkPolicy::None)
        .map_err(|e| format!("SetHardlinkPolicy: {e}"))?;
    info.SetAllowPinning(true)
        .map_err(|e| format!("SetAllowPinning: {e}"))?;
    // A single vault must open the SyncRoot itself, not its application-data parent.
    info.SetShowSiblingsAsGroup(false)
        .map_err(|e| format!("SetShowSiblingsAsGroup: {e}"))?;
    Ok(())
}

#[cfg(windows)]
fn append_property_definitions(info: &StorageProviderSyncRootInfo) -> Result<(), String> {
    let definitions = info
        .StorageProviderItemPropertyDefinitions()
        .map_err(|e| format!("StorageProviderItemPropertyDefinitions: {e}"))?;
    for spec in default_item_property_definitions() {
        let def = StorageProviderItemPropertyDefinition::new()
            .map_err(|e| format!("StorageProviderItemPropertyDefinition::new: {e}"))?;
        def.SetId(spec.id).map_err(|e| format!("SetId: {e}"))?;
        def.SetDisplayNameResource(&HSTRING::from(spec.display_name_resource))
            .map_err(|e| format!("SetDisplayNameResource: {e}"))?;
        definitions
            .Append(&def)
            .map_err(|e| format!("PropertyDefinitions::Append: {e}"))?;
    }
    Ok(())
}

/// Registers the SyncRoot in WinRT `StorageProviderSyncRootManager` without PowerShell.
#[cfg(windows)]
pub fn register_winrt_sync_root(config: &WinrtSyncRootConfig) -> Result<(), String> {
    init_winrt_mta()?;
    let sid = current_user_sid()?;
    let sync_root_id = build_sync_root_id(&sid)?;

    let normalized_root = normalize_windows_path(&config.root_path);
    let normalized_icon = normalize_icon_resource(&config.icon_resource);
    let identity_bytes: &[u8] = if config.identity.is_empty() {
        b"TeleVaultSyncRoot"
    } else {
        &config.identity
    };

    let folder = StorageFolder::GetFolderFromPathAsync(&HSTRING::from(&normalized_root))
        .map_err(|e| format!("GetFolderFromPathAsync: {e}"))?
        .join()
        .map_err(|e| format!("GetFolderFromPathAsync::join: {e}"))?;

    let context_buffer = build_context_buffer(identity_bytes)?;
    let info = StorageProviderSyncRootInfo::new()
        .map_err(|e| format!("StorageProviderSyncRootInfo::new: {e}"))?;
    info.SetId(&HSTRING::from(&sync_root_id))
        .map_err(|e| format!("SetId: {e}"))?;
    info.SetProviderId(PROVIDER_GUID)
        .map_err(|e| format!("SetProviderId: {e}"))?;
    info.SetDisplayNameResource(&HSTRING::from(&config.display_name))
        .map_err(|e| format!("SetDisplayNameResource: {e}"))?;
    info.SetIconResource(&HSTRING::from(&normalized_icon))
        .map_err(|e| format!("SetIconResource: {e}"))?;
    info.SetVersion(&HSTRING::from(&config.version))
        .map_err(|e| format!("SetVersion: {e}"))?;
    info.SetPath(&folder)
        .map_err(|e| format!("SetPath: {e}"))?;
    info.SetContext(&context_buffer)
        .map_err(|e| format!("SetContext: {e}"))?;

    apply_policies(&info)?;
    append_property_definitions(&info)?;

    let _ = StorageProviderSyncRootManager::Unregister(&HSTRING::from(&sync_root_id));
    StorageProviderSyncRootManager::Register(&info)
        .map_err(|e| format!("StorageProviderSyncRootManager::Register: {e}"))?;
    let shell_values = sync_root_shell_values(
        &sync_root_id,
        &config.thumbnail_provider_clsid,
        &config.custom_state_handler_clsid,
    );
    if let Err(error) = write_sync_root_shell_values(&shell_values) {
        let rollback = StorageProviderSyncRootManager::Unregister(&HSTRING::from(&sync_root_id));
        return match rollback {
            Ok(()) => Err(format!("{error}; WinRT SyncRoot registration rolled back")),
            Err(rollback_error) => Err(format!(
                "{error}; WinRT rollback also failed: {rollback_error}"
            )),
        };
    }
    Ok(())
}

/// Unregisters the TeleVault WinRT SyncRoot entry for the current user, if present.
#[cfg(windows)]
pub fn unregister_winrt_sync_root() -> Result<(), String> {
    init_winrt_mta()?;
    let sid = current_user_sid()?;
    let sync_root_id = build_sync_root_id(&sid)?;
    StorageProviderSyncRootManager::Unregister(&HSTRING::from(sync_root_id))
        .map_err(|e| format!("StorageProviderSyncRootManager::Unregister: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn explorer_entry_targets_sync_root_instead_of_grouping_under_app_data_parent() {
        init_winrt_mta().unwrap();
        let info = StorageProviderSyncRootInfo::new().unwrap();
        apply_policies(&info).unwrap();
        assert!(!info.ShowSiblingsAsGroup().unwrap());
    }

    #[test]
    fn builds_winrt_sync_root_id_from_sid() {
        let id = build_sync_root_id("S-1-5-21-100-200-300-1001").unwrap();
        assert_eq!(id, "TeleVault!S-1-5-21-100-200-300-1001!TeleVaultSyncRoot");
        assert!(build_sync_root_id("").is_err());
    }

    #[test]
    fn sync_root_shell_values_write_thumbnail_and_custom_state_under_real_id() {
        let values = sync_root_shell_values(
            "TeleVault!S-1-5-21-100-200-300-1001!TeleVaultSyncRoot",
            "{A1B2C3D4-7E1E-4A01-9001-000000000002}",
            "{A1B2C3D4-7E1E-4A01-9001-000000000006}",
        );
        assert_eq!(values.len(), 2);
        assert_eq!(
            values[0].0,
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\TeleVault!S-1-5-21-100-200-300-1001!TeleVaultSyncRoot"
        );
        assert_eq!(values[0].1, "ThumbnailProvider");
        assert_eq!(values[0].2, "{A1B2C3D4-7E1E-4A01-9001-000000000002}");
        assert_eq!(values[1].1, "CustomStateHandler");
        assert!(sync_root_shell_values("TeleVault!S-1!TeleVaultSyncRoot", "", "").is_empty());
    }

    #[test]
    fn builds_property_definition_spec_with_estado_televault() {
        let defs = default_item_property_definitions();
        assert_eq!(
            defs,
            vec![ItemPropertyDefinitionSpec {
                id: 1,
                display_name_resource: "Estado TeleVault".to_string(),
            }]
        );
    }
}
