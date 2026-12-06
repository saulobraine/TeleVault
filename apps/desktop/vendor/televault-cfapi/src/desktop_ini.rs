//! Windows Explorer `desktop.ini` protection and attribute setup for the SyncRoot folder.

use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf, Prefix};

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_NORMAL,
    FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_SYSTEM, FILE_FLAGS_AND_ATTRIBUTES,
    INVALID_FILE_ATTRIBUTES,
};
#[cfg(windows)]
use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_UPDATEDIR, SHCNF_PATHW};

/// Validates that `raw` is a local absolute path without NUL bytes, UNC/device prefixes, or parent traversal.
pub fn validate_root_directory_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.starts_with(r"\\")
        || trimmed.starts_with("//")
    {
        return Err("desktop.ini target path must be a non-empty local path".into());
    }
    let candidate = Path::new(trimmed);
    if !candidate.is_absolute() {
        return Err("desktop.ini target path must be absolute".into());
    }
    for component in candidate.components() {
        match component {
            Component::ParentDir => {
                return Err("desktop.ini target path must not contain '..'".into());
            }
            Component::Prefix(prefix) => match prefix.kind() {
                Prefix::UNC(..) | Prefix::VerbatimUNC(..) | Prefix::DeviceNS(..) => {
                    return Err("desktop.ini target path must not be a UNC or device path".into());
                }
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::Verbatim(_) => {}
            },
            _ => {}
        }
    }
    Ok(candidate.to_path_buf())
}

/// Formats `[.ShellClassInfo]` content with CRLF line endings.
pub fn format_desktop_ini_content(icon_path: &str, info_tip: &str) -> String {
    let mut out = String::from("[.ShellClassInfo]\r\n");
    let clean_icon = icon_path.trim();
    if !clean_icon.is_empty() {
        out.push_str(&format!("IconResource={clean_icon},0\r\n"));
    }
    let clean_tip = info_tip.trim();
    if !clean_tip.is_empty() {
        out.push_str(&format!("InfoTip={clean_tip}\r\n"));
    }
    out
}

/// Returns the combined `HIDDEN | SYSTEM` attribute mask for `desktop.ini`.
pub fn desktop_ini_attributes(hidden_attr: u32, system_attr: u32) -> u32 {
    hidden_attr | system_attr
}

/// Adds `FILE_ATTRIBUTE_READONLY` to existing folder attributes without clearing other flags.
pub fn folder_readonly_attributes(existing_attrs: u32, readonly_attr: u32) -> u32 {
    existing_attrs | readonly_attr
}

#[cfg(windows)]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn set_win32_attributes(path: &Path, attrs: u32) -> Result<(), String> {
    let wide_path = wide(&path.to_string_lossy());
    unsafe {
        SetFileAttributesW(
            PCWSTR::from_raw(wide_path.as_ptr()),
            FILE_FLAGS_AND_ATTRIBUTES(attrs),
        )
        .map_err(|error| format!("SetFileAttributesW {}: {error}", path.display()))
    }
}

#[cfg(windows)]
fn get_win32_attributes(path: &Path) -> Result<u32, String> {
    let wide_path = wide(&path.to_string_lossy());
    let attrs = unsafe { GetFileAttributesW(PCWSTR::from_raw(wide_path.as_ptr())) };
    if attrs == INVALID_FILE_ATTRIBUTES {
        return Err(format!("GetFileAttributesW {} failed", path.display()));
    }
    Ok(attrs)
}

#[cfg(windows)]
fn resolve_target_root(cmd: &Value, fallback_root: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(raw) = cmd.get("path").and_then(Value::as_str) {
        return validate_root_directory_path(raw);
    }
    let fallback = fallback_root.ok_or_else(|| "missing string field: path".to_string())?;
    validate_root_directory_path(&fallback.to_string_lossy())
}

/// Ensures `<path>\desktop.ini` exists with `HIDDEN|SYSTEM`, `<path>` has `READONLY`, and notifies Explorer.
#[cfg(windows)]
pub fn ensure_root_desktop_ini(cmd: &Value, fallback_root: Option<&Path>) -> Result<Value, String> {
    let root_dir = resolve_target_root(cmd, fallback_root)?;
    let meta = std::fs::symlink_metadata(&root_dir)
        .map_err(|error| format!("stat {}: {error}", root_dir.display()))?;
    if !meta.is_dir() {
        return Err(format!("target path is not a directory: {}", root_dir.display()));
    }

    let icon_path = cmd.get("iconPath").and_then(Value::as_str).unwrap_or("");
    let info_tip = cmd.get("infoTip").and_then(Value::as_str).unwrap_or("");
    let content = format_desktop_ini_content(icon_path, info_tip);

    let ini_path = root_dir.join("desktop.ini");
    if ini_path.exists() {
        set_win32_attributes(&ini_path, FILE_ATTRIBUTE_NORMAL.0)?;
    }
    std::fs::write(&ini_path, content.as_bytes())
        .map_err(|error| format!("write {}: {error}", ini_path.display()))?;

    let ini_attrs = desktop_ini_attributes(FILE_ATTRIBUTE_HIDDEN.0, FILE_ATTRIBUTE_SYSTEM.0);
    set_win32_attributes(&ini_path, ini_attrs)?;

    let existing_root_attrs = get_win32_attributes(&root_dir)?;
    let updated_root_attrs =
        folder_readonly_attributes(existing_root_attrs, FILE_ATTRIBUTE_READONLY.0);
    if updated_root_attrs != existing_root_attrs {
        set_win32_attributes(&root_dir, updated_root_attrs)?;
    }

    let wide_root = wide(&root_dir.to_string_lossy());
    unsafe {
        SHChangeNotify(
            SHCNE_UPDATEDIR,
            SHCNF_PATHW,
            Some(wide_root.as_ptr().cast()),
            None,
        );
    }

    Ok(json!({
        "updated": true,
        "path": root_dir.to_string_lossy(),
        "desktopIni": ini_path.to_string_lossy(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_desktop_ini_with_and_without_icon_path() {
        let with_icon = format_desktop_ini_content(r"C:\Program Files\TeleVault\app.ico", "TeleVault Cloud");
        assert_eq!(
            with_icon,
            "[.ShellClassInfo]\r\nIconResource=C:\\Program Files\\TeleVault\\app.ico,0\r\nInfoTip=TeleVault Cloud\r\n"
        );

        let without_icon = format_desktop_ini_content("   ", "TeleVault Cloud");
        assert_eq!(
            without_icon,
            "[.ShellClassInfo]\r\nInfoTip=TeleVault Cloud\r\n"
        );
    }

    #[test]
    fn computes_hidden_system_and_preserves_existing_folder_attributes() {
        const HIDDEN: u32 = 0x02;
        const SYSTEM: u32 = 0x04;
        const READONLY: u32 = 0x01;
        const DIRECTORY: u32 = 0x10;
        const PINNED: u32 = 0x0008_0000;

        assert_eq!(desktop_ini_attributes(HIDDEN, SYSTEM), HIDDEN | SYSTEM);
        assert_eq!(
            folder_readonly_attributes(DIRECTORY | PINNED, READONLY),
            DIRECTORY | PINNED | READONLY
        );
    }

    #[test]
    fn validates_root_directory_path_rejecting_relative_nul_and_traversal() {
        assert!(validate_root_directory_path("").is_err());
        assert!(validate_root_directory_path("TeleVault").is_err());
        assert!(validate_root_directory_path(r"C:\Users\admin\..\TeleVault").is_err());
        assert!(validate_root_directory_path("C:\\Users\\admin\0\\TeleVault").is_err());
        assert!(validate_root_directory_path(r"\\server\share\TeleVault").is_err());
        assert!(validate_root_directory_path("//server/share/TeleVault").is_err());
        assert!(validate_root_directory_path(r"\\?\UNC\server\share\TeleVault").is_err());
        assert!(validate_root_directory_path(r"\\.\C:\TeleVault").is_err());
        assert_eq!(
            validate_root_directory_path(r"C:\Users\admin\TeleVault").unwrap(),
            PathBuf::from(r"C:\Users\admin\TeleVault")
        );
    }

    #[cfg(windows)]
    #[test]
    fn ensure_root_desktop_ini_writes_file_and_sets_win32_attributes() {
        let dir = std::env::temp_dir().join(format!(
            "televault_desktop_ini_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let res = ensure_root_desktop_ini(
            &json!({
                "path": dir.to_string_lossy(),
                "iconPath": r"C:\TeleVault\app.ico",
                "infoTip": "TeleVault Sync",
            }),
            None,
        )
        .expect("ensure_root_desktop_ini");
        assert_eq!(res["updated"], true);

        let ini_path = dir.join("desktop.ini");
        let content = std::fs::read_to_string(&ini_path).unwrap();
        assert!(content.contains("[.ShellClassInfo]\r\n"));
        assert!(content.contains("IconResource=C:\\TeleVault\\app.ico,0\r\n"));
        assert!(content.contains("InfoTip=TeleVault Sync\r\n"));

        let ini_attrs = get_win32_attributes(&ini_path).unwrap();
        assert_ne!(ini_attrs & FILE_ATTRIBUTE_HIDDEN.0, 0);
        assert_ne!(ini_attrs & FILE_ATTRIBUTE_SYSTEM.0, 0);

        let dir_attrs = get_win32_attributes(&dir).unwrap();
        assert_ne!(dir_attrs & FILE_ATTRIBUTE_READONLY.0, 0);

        // Clean up attributes so temp dir removal succeeds cleanly
        let _ = set_win32_attributes(&ini_path, FILE_ATTRIBUTE_NORMAL.0);
        let _ = set_win32_attributes(&dir, dir_attrs & !FILE_ATTRIBUTE_READONLY.0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
