//! Cloud Files placeholder creation, conversion, metadata helpers, and recursive pinning.

use serde_json::{json, Value};
#[cfg(windows)]
use std::path::{Path, PathBuf};

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows::Win32::Storage::CloudFilters::{
    CfCloseHandle, CfConvertToPlaceholder, CfCreatePlaceholders, CfDehydratePlaceholder,
    CfGetPlaceholderStateFromAttributeTag, CfHydratePlaceholder, CfOpenFileWithOplock,
    CfSetInSyncState, CfSetPinState, CfUpdatePlaceholder, CF_CONVERT_FLAG_MARK_IN_SYNC,
    CF_CREATE_FLAG_NONE, CF_DEHYDRATE_FLAG_NONE, CF_FS_METADATA, CF_HYDRATE_FLAG_NONE,
    CF_IN_SYNC_STATE_IN_SYNC, CF_IN_SYNC_STATE_NOT_IN_SYNC, CF_OPEN_FILE_FLAG_NONE,
    CF_PIN_STATE_EXCLUDED, CF_PIN_STATE_INHERIT, CF_PIN_STATE_PINNED, CF_PIN_STATE_UNPINNED,
    CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC, CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE,
    CF_PLACEHOLDER_CREATE_INFO, CF_PLACEHOLDER_STATE_PLACEHOLDER, CF_SET_IN_SYNC_FLAG_NONE,
    CF_SET_PIN_FLAG_NONE, CF_UPDATE_FLAG_NONE,
};
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FindClose, FindFirstFileW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL,
    FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, OPEN_EXISTING, SYNCHRONIZE,
    WIN32_FIND_DATAW,
};

/// Converts a u64 Windows FILETIME into the signed i64 expected by `FILE_BASIC_INFO`.
pub fn windows_file_time(file_time: u64) -> i64 {
    file_time as i64
}

/// Converts Unix epoch milliseconds into Windows FILETIME (100-ns intervals since 1601-01-01).
pub fn unix_ms_to_windows_file_time(unix_ms: u64) -> i64 {
    if unix_ms == 0 {
        return 0;
    }
    const EPOCH_DIFF_MS: u64 = 11_644_473_600_000;
    unix_ms.saturating_add(EPOCH_DIFF_MS).saturating_mul(10_000) as i64
}

/// Sets or clears `FILE_ATTRIBUTE_DIRECTORY` depending on entry kind.
pub fn placeholder_file_attributes(
    is_directory: bool,
    file_attributes: u32,
    directory_attribute: u32,
) -> u32 {
    match is_directory {
        true => file_attributes | directory_attribute,
        false => file_attributes & !directory_attribute,
    }
}

/// Computes `(FileAttributes, FileSize)` for a file or directory placeholder.
pub fn placeholder_metadata(
    is_directory: bool,
    file_size: u64,
    file_attributes: u32,
    directory_attribute: u32,
) -> (u32, i64) {
    let attributes = placeholder_file_attributes(is_directory, file_attributes, directory_attribute);
    let size = match is_directory {
        true => 0,
        false => file_size as i64,
    };
    (attributes, size)
}

/// Case-insensitive Windows wildcard matching (`*` and `?`).
pub fn matches_windows_file_pattern(name: &str, pattern: &str) -> bool {
    if pattern.is_empty() || pattern == "*" {
        return true;
    }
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

/// Normalizes a SyncRoot-relative path into canonical forward-slash `FileIdentity`.
pub fn canonical_identity(rel_path: &str) -> String {
    rel_path
        .replace('\\', "/")
        .trim_matches('/')
        .to_string()
}

fn validate_relative_segments(rel_path: &str) -> Result<Vec<String>, String> {
    let trimmed = rel_path.trim_matches(['/', '\\']);
    if trimmed.is_empty() {
        return Err("placeholder path must be a non-empty relative path without dot segments".into());
    }
    let mut segments = Vec::new();
    for part in trimmed.split(['/', '\\']) {
        if part.is_empty() || part == "." || part == ".." {
            return Err("placeholder path must be a non-empty relative path without dot segments".into());
        }
        segments.push(part.to_string());
    }
    Ok(segments)
}

/// Splits a relative file path into ordered ancestor directory relative paths.
pub fn parent_directory_chain(rel_file_path: &str) -> Result<Vec<String>, String> {
    let mut segments = validate_relative_segments(rel_file_path)?;
    segments.pop();
    Ok(accumulate_chain(&segments))
}

/// Splits a relative directory path into ordered ancestor + leaf directory paths.
pub fn directory_chain(rel_dir_path: &str) -> Result<Vec<String>, String> {
    let segments = validate_relative_segments(rel_dir_path)?;
    Ok(accumulate_chain(&segments))
}

fn accumulate_chain(segments: &[String]) -> Vec<String> {
    let mut chain = Vec::with_capacity(segments.len());
    let mut acc = String::new();
    for seg in segments {
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(seg);
        chain.push(acc.clone());
    }
    chain
}

#[cfg(windows)]
pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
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
struct ProtectedCfHandle(HANDLE);

#[cfg(windows)]
impl Drop for ProtectedCfHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe { CfCloseHandle(self.0) };
        }
    }
}

#[cfg(windows)]
fn open_metadata_handle(full_path: &Path) -> Result<OwnedWin32Handle, String> {
    let wide_path = wide(&full_path.to_string_lossy());
    let access = FILE_READ_ATTRIBUTES.0 | FILE_WRITE_ATTRIBUTES.0 | SYNCHRONIZE.0;
    let share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    let handle = unsafe {
        CreateFileW(
            PCWSTR::from_raw(wide_path.as_ptr()),
            access,
            share,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
    }
    .map_err(|e| format!("open metadata handle {}: {e}", full_path.display()))?;
    Ok(OwnedWin32Handle(handle))
}

#[cfg(windows)]
fn is_cfapi_placeholder(full_path: &Path) -> Result<bool, String> {
    let wide_path = wide(&full_path.to_string_lossy());
    let mut find_data = WIN32_FIND_DATAW::default();
    let find_handle = unsafe { FindFirstFileW(PCWSTR::from_raw(wide_path.as_ptr()), &mut find_data) }
        .map_err(|e| format!("FindFirstFileW {}: {e}", full_path.display()))?;
    unsafe {
        let _ = FindClose(find_handle);
    }
    let state = unsafe {
        CfGetPlaceholderStateFromAttributeTag(find_data.dwFileAttributes, find_data.dwReserved0)
    };
    Ok(state.contains(CF_PLACEHOLDER_STATE_PLACEHOLDER))
}

#[cfg(windows)]
fn ensure_single_directory_placeholder(root: &Path, dir_rel: &str) -> Result<(), String> {
    let full = root.join(dir_rel.replace('/', "\\"));
    let identity = canonical_identity(dir_rel);
    let identity_bytes = identity.as_bytes();

    if full.exists() {
        if is_cfapi_placeholder(&full)? {
            return Ok(());
        }
        let handle = open_metadata_handle(&full)?;
        unsafe {
            CfConvertToPlaceholder(
                handle.0,
                Some(identity_bytes.as_ptr().cast()),
                identity_bytes.len() as u32,
                CF_CONVERT_FLAG_MARK_IN_SYNC,
                None,
                None,
            )
            .map_err(|e| format!("CfConvertToPlaceholder {}: {e}", full.display()))?;
        }
        return Ok(());
    }

    let parent = full.parent().ok_or("directory placeholder has no parent")?;
    let name = full
        .file_name()
        .ok_or("directory placeholder has no filename")?
        .to_string_lossy();
    let parent_wide = wide(&parent.to_string_lossy());
    let name_wide = wide(&name);
    let metadata = CF_FS_METADATA {
        BasicInfo: FILE_BASIC_INFO {
            FileAttributes: FILE_ATTRIBUTE_DIRECTORY.0,
            ..Default::default()
        },
        FileSize: 0,
    };
    let mut item = CF_PLACEHOLDER_CREATE_INFO {
        RelativeFileName: PCWSTR::from_raw(name_wide.as_ptr()),
        FsMetadata: metadata,
        FileIdentity: identity_bytes.as_ptr().cast(),
        FileIdentityLength: identity_bytes.len() as u32,
        Flags: CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE | CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC,
        ..Default::default()
    };
    unsafe {
        CfCreatePlaceholders(
            PCWSTR::from_raw(parent_wide.as_ptr()),
            std::slice::from_mut(&mut item),
            CF_CREATE_FLAG_NONE,
            None,
        )
        .map_err(|e| format!("CfCreatePlaceholders dir {}: {e}", full.display()))?;
    }
    if item.Result.is_err() {
        return Err(format!("CfCreatePlaceholders dir item failed: {:?}", item.Result));
    }
    Ok(())
}

/// Ensures every directory in `rel_dir` exists as a real CFAPI directory placeholder.
#[cfg(windows)]
pub fn ensure_directory_placeholder_chain(root: &Path, rel_dir: &str) -> Result<(), String> {
    for dir_rel in directory_chain(rel_dir)? {
        ensure_single_directory_placeholder(root, &dir_rel)?;
    }
    Ok(())
}

#[cfg(windows)]
fn field_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field: {key}"))
}

#[cfg(windows)]
fn resolve_item_path(root: &Path, rel: &str, allow_root: bool) -> Result<(PathBuf, String), String> {
    let trimmed = rel.trim_matches(['/', '\\']);
    if trimmed.is_empty() {
        if allow_root {
            return Ok((root.to_path_buf(), String::new()));
        }
        return Err("placeholder path must be a non-empty relative path without dot segments".into());
    }
    let segments = validate_relative_segments(trimmed)?;
    let canonical = segments.join("/");
    let full = root.join(canonical.replace('/', "\\"));
    Ok((full, canonical))
}

/// Creates a file (or directory) placeholder and all parent directory placeholders.
#[cfg(windows)]
pub fn create_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let is_dir = cmd.get("isDir").and_then(Value::as_bool).unwrap_or(false);
    if is_dir {
        ensure_directory_placeholder_chain(root, rel)?;
        return Ok(json!({ "created": true, "path": rel, "isDir": true, "processed": 1 }));
    }

    let size = cmd.get("size").and_then(Value::as_u64).ok_or("missing placeholder size")?;
    let parents = parent_directory_chain(rel)?;
    if let Some(immediate_parent) = parents.last() {
        ensure_directory_placeholder_chain(root, immediate_parent)?;
    }

    let (full, identity) = resolve_item_path(root, rel, false)?;
    let parent = full.parent().ok_or("placeholder has no parent")?;
    let name = full
        .file_name()
        .ok_or("placeholder has no filename")?
        .to_string_lossy();
    let parent_wide = wide(&parent.to_string_lossy());
    let name_wide = wide(&name);
    let identity_bytes = identity.as_bytes();
    let creation_ms = cmd.get("creationTimeMs").and_then(Value::as_u64).unwrap_or(0);
    let mtime_ms = cmd.get("mtimeMs").and_then(Value::as_u64).unwrap_or(creation_ms);
    let creation_ft = unix_ms_to_windows_file_time(creation_ms);
    let write_ft = unix_ms_to_windows_file_time(mtime_ms);
    let metadata = CF_FS_METADATA {
        BasicInfo: FILE_BASIC_INFO {
            CreationTime: creation_ft,
            LastAccessTime: write_ft,
            LastWriteTime: write_ft,
            FileAttributes: FILE_ATTRIBUTE_NORMAL.0,
            ..Default::default()
        },
        FileSize: size as i64,
    };
    let mut item = CF_PLACEHOLDER_CREATE_INFO {
        RelativeFileName: PCWSTR::from_raw(name_wide.as_ptr()),
        FsMetadata: metadata,
        FileIdentity: identity_bytes.as_ptr().cast(),
        FileIdentityLength: identity_bytes.len() as u32,
        // Never set MARK_IN_SYNC on an unhydrated online-only file placeholder.
        Flags: CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE,
        ..Default::default()
    };
    let mut processed = 0u32;
    unsafe {
        CfCreatePlaceholders(
            PCWSTR::from_raw(parent_wide.as_ptr()),
            std::slice::from_mut(&mut item),
            CF_CREATE_FLAG_NONE,
            Some(&mut processed),
        )
        .map_err(|e| format!("CfCreatePlaceholders: {e}"))?;
    }
    if item.Result.is_err() {
        return Err(format!("CfCreatePlaceholders item failed: {:?}", item.Result));
    }
    Ok(json!({ "created": true, "path": rel, "processed": processed }))
}

#[cfg(windows)]
pub fn set_in_sync_state(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let state = cmd
        .get("state")
        .and_then(Value::as_u64)
        .ok_or("missing in-sync state")?;
    let insync_state = match state {
        1 => CF_IN_SYNC_STATE_IN_SYNC,
        2 => CF_IN_SYNC_STATE_NOT_IN_SYNC,
        other => return Err(format!("invalid in-sync state: {other}")),
    };
    let (full, _) = resolve_item_path(root, rel, false)?;
    let handle = open_metadata_handle(&full)?;
    unsafe {
        CfSetInSyncState(handle.0, insync_state, CF_SET_IN_SYNC_FLAG_NONE, None)
            .map_err(|e| format!("CfSetInSyncState: {e}"))?;
    }
    Ok(json!({ "inSyncState": state, "path": rel }))
}

#[cfg(windows)]
pub fn set_pin_state(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let state = field_string(cmd, "pinState")?;
    let pin = match state {
        "pinned" => CF_PIN_STATE_PINNED,
        "unpinned" => CF_PIN_STATE_UNPINNED,
        "excluded" => CF_PIN_STATE_EXCLUDED,
        "inherit" => CF_PIN_STATE_INHERIT,
        other => return Err(format!("invalid pin state: {other}")),
    };
    let (full, _) = resolve_item_path(root, rel, false)?;
    let handle = open_metadata_handle(&full)?;
    unsafe {
        CfSetPinState(handle.0, pin, CF_SET_PIN_FLAG_NONE, None)
            .map_err(|e| format!("CfSetPinState: {e}"))?;
    }
    Ok(json!({ "pinState": state, "path": rel }))
}

#[cfg(windows)]
pub fn hydrate_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    use std::os::windows::io::AsRawHandle;
    let rel = field_string(cmd, "path")?;
    let (full, _) = resolve_item_path(root, rel, false)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&full)
        .map_err(|e| format!("open placeholder {}: {e}", full.display()))?;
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

#[cfg(windows)]
pub fn dehydrate_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    use std::os::windows::io::AsRawHandle;
    const ERROR_CLOUD_FILE_NOT_IN_SYNC: i32 = 0x8007_0179u32 as i32;
    let rel = field_string(cmd, "path")?;
    let (full, _) = resolve_item_path(root, rel, false)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&full)
        .map_err(|e| format!("open placeholder {}: {e}", full.display()))?;
    let handle = HANDLE(file.as_raw_handle());
    let size = file.metadata().map_err(|e| format!("stat placeholder: {e}"))?.len() as i64;
    unsafe {
        CfSetPinState(handle, CF_PIN_STATE_UNPINNED, CF_SET_PIN_FLAG_NONE, None)
            .map_err(|e| format!("CfSetPinState: {e}"))?;
        if let Err(e) = CfDehydratePlaceholder(handle, 0, size, CF_DEHYDRATE_FLAG_NONE, None) {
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

#[cfg(windows)]
fn collect_subtree(start: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>), String> {
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut stack = vec![start.to_path_buf()];
    while let Some(current) = stack.pop() {
        let meta = std::fs::symlink_metadata(&current)
            .map_err(|e| format!("stat {}: {e}", current.display()))?;
        if !meta.is_dir() {
            files.push(current);
            continue;
        }
        dirs.push(current.clone());
        let entries = std::fs::read_dir(&current)
            .map_err(|e| format!("read_dir {}: {e}", current.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("read_dir entry: {e}"))?;
            stack.push(entry.path());
        }
    }
    Ok((dirs, files))
}

/// Recursively pins and hydrates a file or folder tree.
#[cfg(windows)]
pub fn hydrate_recursive(root: &Path, cmd: &Value) -> Result<Value, String> {
    use std::os::windows::io::AsRawHandle;
    let rel = cmd.get("path").and_then(Value::as_str).unwrap_or("");
    let (target, _) = resolve_item_path(root, rel, true)?;
    let (dirs, files) = collect_subtree(&target)?;

    for dir in &dirs {
        let handle = open_metadata_handle(dir)?;
        unsafe {
            CfSetPinState(handle.0, CF_PIN_STATE_PINNED, CF_SET_PIN_FLAG_NONE, None)
                .map_err(|e| format!("CfSetPinState dir {}: {e}", dir.display()))?;
        }
    }

    let mut hydrated_count = 0usize;
    let mut errors = Vec::new();
    for file_path in files {
        let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&file_path) else {
            errors.push(format!("open {}", file_path.display()));
            continue;
        };
        let size = file.metadata().map(|m| m.len() as i64).unwrap_or(0);
        let handle = HANDLE(file.as_raw_handle());
        unsafe {
            if let Err(err) = CfSetPinState(handle, CF_PIN_STATE_PINNED, CF_SET_PIN_FLAG_NONE, None) {
                errors.push(format!("{}: {err}", file_path.display()));
                continue;
            }
            if let Err(err) = CfHydratePlaceholder(handle, 0, size, CF_HYDRATE_FLAG_NONE, None) {
                errors.push(format!("{}: {err}", file_path.display()));
                continue;
            }
        }
        hydrated_count += 1;
    }

    Ok(json!({
        "hydratedRecursive": true,
        "path": rel,
        "hydratedCount": hydrated_count,
        "errors": errors,
    }))
}

/// Recursively unpins and dehydrates clean (`IN_SYNC`) files in a file or folder tree.
#[cfg(windows)]
pub fn dehydrate_recursive(root: &Path, cmd: &Value) -> Result<Value, String> {
    use std::os::windows::io::AsRawHandle;
    const ERROR_CLOUD_FILE_NOT_IN_SYNC: i32 = 0x8007_0179u32 as i32;
    let rel = cmd.get("path").and_then(Value::as_str).unwrap_or("");
    let (target, _) = resolve_item_path(root, rel, true)?;
    let (dirs, files) = collect_subtree(&target)?;

    for dir in &dirs {
        let handle = open_metadata_handle(dir)?;
        unsafe {
            CfSetPinState(handle.0, CF_PIN_STATE_UNPINNED, CF_SET_PIN_FLAG_NONE, None)
                .map_err(|e| format!("CfSetPinState dir {}: {e}", dir.display()))?;
        }
    }

    let mut dehydrated_count = 0usize;
    let mut skipped_count = 0usize;
    let mut errors = Vec::new();
    for file_path in files {
        let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&file_path) else {
            errors.push(format!("open {}", file_path.display()));
            continue;
        };
        let size = file.metadata().map(|m| m.len() as i64).unwrap_or(0);
        let handle = HANDLE(file.as_raw_handle());
        unsafe {
            if let Err(err) = CfSetPinState(handle, CF_PIN_STATE_UNPINNED, CF_SET_PIN_FLAG_NONE, None) {
                errors.push(format!("{}: {err}", file_path.display()));
                continue;
            }
            match CfDehydratePlaceholder(handle, 0, size, CF_DEHYDRATE_FLAG_NONE, None) {
                Ok(()) => dehydrated_count += 1,
                Err(err) if err.code().0 == ERROR_CLOUD_FILE_NOT_IN_SYNC => skipped_count += 1,
                Err(err) => errors.push(format!("{}: {err}", file_path.display())),
            }
        }
    }

    Ok(json!({
        "dehydratedRecursive": true,
        "path": rel,
        "dehydratedCount": dehydrated_count,
        "skippedCount": skipped_count,
        "errors": errors,
    }))
}

/// Updates `FileIdentity` of a placeholder in-place after a rename/move completion.
#[cfg(windows)]
pub fn update_placeholder_identity(full_path: &Path, new_identity: &str) -> Result<(), String> {
    let wide_path = wide(&full_path.to_string_lossy());
    let raw_handle = unsafe { CfOpenFileWithOplock(PCWSTR::from_raw(wide_path.as_ptr()), CF_OPEN_FILE_FLAG_NONE) }
        .map_err(|e| format!("CfOpenFileWithOplock {}: {e}", full_path.display()))?;
    let handle = ProtectedCfHandle(raw_handle);
    let canonical = canonical_identity(new_identity);
    let identity_bytes = canonical.as_bytes();
    unsafe {
        CfUpdatePlaceholder(
            handle.0,
            None,
            Some(identity_bytes.as_ptr().cast()),
            identity_bytes.len() as u32,
            None,
            CF_UPDATE_FLAG_NONE,
            None,
            None,
        )
        .map_err(|e| format!("CfUpdatePlaceholder {}: {e}", full_path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn canonical_identity_normalizes_separators_and_leading_slashes() {
        assert_eq!(canonical_identity(r"\docs\2026\a.txt"), "docs/2026/a.txt");
        assert_eq!(canonical_identity("/fotos/img.png"), "fotos/img.png");
    }

    #[test]
    fn directory_chain_builds_ordered_ancestors_and_rejects_traversal() {
        assert_eq!(
            parent_directory_chain(r"docs\2026\relatorio.pdf").unwrap(),
            vec!["docs", "docs/2026"]
        );
        assert_eq!(parent_directory_chain("root.txt").unwrap(), Vec::<String>::new());
        assert_eq!(
            directory_chain("/a/b/c").unwrap(),
            vec!["a", "a/b", "a/b/c"]
        );
        assert!(parent_directory_chain("../secret.txt").is_err());
        assert!(directory_chain("").is_err());
    }
}
