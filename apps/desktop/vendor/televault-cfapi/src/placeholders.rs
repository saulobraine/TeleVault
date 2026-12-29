//! Cloud Files placeholder creation, conversion, metadata helpers, and recursive pinning.

use serde_json::{json, Value};
use std::path::{Component, Path};
#[cfg(windows)]
use std::path::PathBuf;

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows::Win32::Storage::CloudFilters::{
    CfCloseHandle, CfConvertToPlaceholder, CfCreatePlaceholders, CfDehydratePlaceholder,
    CfGetPlaceholderInfo, CfGetPlaceholderStateFromAttributeTag, CfHydratePlaceholder,
    CfOpenFileWithOplock, CfSetInSyncState, CfSetPinState, CfUpdatePlaceholder,
    CF_CONVERT_FLAG_MARK_IN_SYNC, CF_CREATE_FLAG_NONE, CF_DEHYDRATE_FLAG_NONE, CF_FS_METADATA,
    CF_HYDRATE_FLAG_NONE, CF_IN_SYNC_STATE_IN_SYNC, CF_IN_SYNC_STATE_NOT_IN_SYNC,
    CF_OPEN_FILE_FLAG_NONE, CF_PIN_STATE_EXCLUDED, CF_PIN_STATE_INHERIT, CF_PIN_STATE_PINNED,
    CF_PIN_STATE_UNPINNED, CF_PLACEHOLDER_BASIC_INFO, CF_PLACEHOLDER_CREATE_FLAGS,
    CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC, CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE,
    CF_PLACEHOLDER_CREATE_INFO, CF_PLACEHOLDER_INFO_BASIC,
    CF_PLACEHOLDER_STATE_PARTIAL, CF_PLACEHOLDER_STATE_PLACEHOLDER, CF_SET_IN_SYNC_FLAG_NONE,
    CF_SET_PIN_FLAG_NONE, CF_UPDATE_FLAGS, CF_UPDATE_FLAG_DEHYDRATE,
    CF_UPDATE_FLAG_MARK_IN_SYNC, CF_UPDATE_FLAG_NONE,
};
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FileStandardInfo, FindClose, FindFirstFileW, GetFileInformationByHandle,
    GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
    FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_STANDARD_INFO, FILE_WRITE_ATTRIBUTES, OPEN_EXISTING,
    SYNCHRONIZE, WIN32_FIND_DATAW,
};
#[cfg(windows)]
use windows::Win32::UI::Shell::{
    SHChangeNotify, SHCNE_ID, SHCNE_UPDATEDIR, SHCNE_UPDATEITEM, SHCNF_PATHW,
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
    if rel_path.contains('\0')
        || rel_path.contains(':')
        || rel_path.starts_with(r"\\")
        || rel_path.starts_with("//")
    {
        return Err("placeholder path must be a safe relative path".into());
    }
    let trimmed = rel_path.trim_matches(['/', '\\']);
    if trimmed.is_empty() {
        return Err("placeholder path must be a non-empty relative path without dot segments".into());
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return Err("placeholder path must be relative".into());
    }
    let mut segments = Vec::new();
    for component in candidate.components() {
        match component {
            Component::Normal(part) => {
                let text = part
                    .to_str()
                    .ok_or_else(|| "placeholder path contains invalid UTF-8".to_string())?;
                if text.is_empty() || text == "." || text == ".." || text.contains(':') || text.contains('\0') {
                    return Err("placeholder path must be a non-empty relative path without dot segments".into());
                }
                segments.push(text.to_string());
            }
            Component::Prefix(_) | Component::RootDir | Component::ParentDir | Component::CurDir => {
                return Err("placeholder path must not contain prefixes, root, or dot segments".into());
            }
        }
    }
    if segments.is_empty() {
        return Err("placeholder path must be a non-empty relative path without dot segments".into());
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

fn strip_sync_root_prefix<'a>(root: &Path, candidate: &'a str) -> Option<&'a str> {
    if candidate.contains('\0') {
        return None;
    }
    let root_norm = root.to_string_lossy().replace('/', "\\");
    let root_trimmed = root_norm.trim_end_matches('\\');
    if root_trimmed.is_empty() {
        return None;
    }
    let candidate_norm = candidate.replace('/', "\\");
    let root_lower = root_trimmed.to_ascii_lowercase();
    let cand_lower = candidate_norm.to_ascii_lowercase();
    let prefix = format!("{root_lower}\\");
    if !cand_lower.starts_with(&prefix) {
        return None;
    }
    // Slice the original string by character count to preserve Unicode casing safely
    // (root/prefix comparison is ASCII case-insensitive).
    let prefix_chars = prefix.chars().count();
    let byte_offset = candidate
        .char_indices()
        .nth(prefix_chars)
        .map(|(idx, _)| idx)?;
    Some(&candidate[byte_offset..])
}

#[cfg(windows)]
fn resolve_item_path(root: &Path, rel: &str, allow_root: bool) -> Result<(PathBuf, String), String> {
    if rel.contains('\0') {
        return Err("placeholder path must be a safe relative path".into());
    }
    // Some callers (e.g. SyncBridge -> setInSyncState) pass an absolute path
    // strictly inside SyncRoot. Strip the root prefix first, then enforce the
    // exact same relative-segment safety checks on the suffix.
    let rel = strip_sync_root_prefix(root, rel).unwrap_or(rel);
    if rel.contains(':') || rel.starts_with(r"\\") || rel.starts_with("//") {
        return Err("placeholder path must be a safe relative path".into());
    }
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
    if !full.starts_with(root) {
        return Err("resolved placeholder path escapes SyncRoot".into());
    }
    Ok((full, canonical))
}

/// Create flags for remote-backed file placeholders (online-only or fetched batch).
/// `MARK_IN_SYNC` is orthogonal to hydration state: dehydrated + IN_SYNC shows
/// the blue cloud icon in Windows Explorer and allows quota dehydration.
#[cfg(windows)]
pub(crate) fn file_placeholder_create_flags() -> CF_PLACEHOLDER_CREATE_FLAGS {
    CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE | CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC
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
    let file_attrs = online_only_placeholder_attributes(
        false,
        FILE_ATTRIBUTE_NORMAL.0,
        FILE_ATTRIBUTE_DIRECTORY.0,
        FILE_ATTRIBUTE_OFFLINE.0,
    );
    let metadata = CF_FS_METADATA {
        BasicInfo: FILE_BASIC_INFO {
            CreationTime: creation_ft,
            LastAccessTime: write_ft,
            LastWriteTime: write_ft,
            FileAttributes: file_attrs,
            ..Default::default()
        },
        FileSize: size as i64,
    };
    let mut item = CF_PLACEHOLDER_CREATE_INFO {
        RelativeFileName: PCWSTR::from_raw(name_wide.as_ptr()),
        FsMetadata: metadata,
        FileIdentity: identity_bytes.as_ptr().cast(),
        FileIdentityLength: identity_bytes.len() as u32,
        // Mark online-only file placeholders in sync so Explorer shows the blue cloud icon.
        Flags: file_placeholder_create_flags(),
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

/// Outcome of a `convertFileToPlaceholder` request against a path on disk.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlaceholderConversion {
    /// The path was an ordinary loose file and has just become a placeholder.
    Converted,
    /// The path already is a placeholder: nothing is rewritten.
    AlreadyPlaceholder,
}

impl PlaceholderConversion {
    /// Decides from the on-disk CFAPI placeholder state whether a conversion is
    /// needed. Reporting the existing state (instead of reconverting) is what
    /// keeps "já em nuvem" truthful across restarts.
    pub fn for_existing_path(is_placeholder: bool) -> Self {
        if is_placeholder {
            return Self::AlreadyPlaceholder;
        }
        Self::Converted
    }

    pub fn to_json(self, rel: &str) -> Value {
        match self {
            Self::Converted => json!({
                "converted": true,
                "alreadyPlaceholder": false,
                "path": rel,
            }),
            Self::AlreadyPlaceholder => json!({
                "converted": false,
                "alreadyPlaceholder": true,
                "path": rel,
            }),
        }
    }
}

/// Converts an existing ordinary file into a CFAPI placeholder, keeping its
/// bytes. Used when a file was written locally before a placeholder could be
/// created: without the conversion it never becomes a cloud file and its
/// Explorer status icon can never be correct.
///
/// A path that already is a placeholder is reported back untouched: rewriting
/// it with MARK_IN_SYNC on every boot re-declared old files as freshly synced
/// and drove a full re-upload of the same 848 files each session.
#[cfg(windows)]
pub fn convert_file_to_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let (full, identity) = resolve_item_path(root, rel, false)?;
    if !full.exists() {
        return Err(format!("cannot convert a missing file: {}", full.display()));
    }
    let is_dir = std::fs::metadata(&full).map(|m| m.is_dir()).unwrap_or(false);
    if is_dir {
        return Err("convertFileToPlaceholder refuses a directory".into());
    }
    let conversion = PlaceholderConversion::for_existing_path(is_cfapi_placeholder(&full)?);
    if conversion == PlaceholderConversion::AlreadyPlaceholder {
        return Ok(conversion.to_json(&rel));
    }
    let identity_bytes = identity.as_bytes();
    let handle = open_metadata_handle(&full)?;
    unsafe {
        CfConvertToPlaceholder(
            handle.0,
            Some(identity_bytes.as_ptr().cast()),
            identity_bytes.len() as u32,
            // Keep the local bytes; mark it in sync because the index already
            // holds this exact file (verified by the caller before calling).
            CF_CONVERT_FLAG_MARK_IN_SYNC,
            None,
            None,
        )
        .map_err(|e| format!("CfConvertToPlaceholder {}: {e}", full.display()))?;
    }
    Ok(PlaceholderConversion::Converted.to_json(&rel))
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

/// Microsoft `IO_REPARSE_TAG_CLOUD`..`IO_REPARSE_TAG_CLOUD_F` family.
const IO_REPARSE_TAG_CLOUD_BASE: u32 = 0x9000_001A;
const IO_REPARSE_TAG_CLOUD_VARIANT_MASK: u32 = 0x0000_F000;

fn is_cloud_reparse_tag(tag: u32) -> bool {
    (tag & !IO_REPARSE_TAG_CLOUD_VARIANT_MASK) == IO_REPARSE_TAG_CLOUD_BASE
}

fn is_allowed_cloud_reparse_entry(is_symlink: bool, reparse_tag: Option<u32>) -> bool {
    !is_symlink && reparse_tag.is_some_and(is_cloud_reparse_tag)
}

#[cfg(windows)]
fn read_reparse_tag(path: &Path) -> Option<u32> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut find_data = WIN32_FIND_DATAW::default();
    let handle = unsafe { FindFirstFileW(PCWSTR(wide.as_ptr()), &mut find_data) }.ok()?;
    let _ = unsafe { FindClose(handle) };
    Some(find_data.dwReserved0)
}

#[cfg(windows)]
fn collect_subtree(start: &Path) -> Result<(Vec<PathBuf>, Vec<PathBuf>, usize), String> {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut skipped_reparse_points = 0usize;
    let mut stack = vec![start.to_path_buf()];
    let mut is_start = true;
    while let Some(current) = stack.pop() {
        let meta = std::fs::symlink_metadata(&current)
            .map_err(|e| format!("stat {}: {e}", current.display()))?;
        let is_reparse_point = meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        if is_reparse_point {
            let is_allowed_cloud_entry = is_allowed_cloud_reparse_entry(
                meta.file_type().is_symlink(),
                read_reparse_tag(&current),
            );
            if !is_allowed_cloud_entry {
                if is_start {
                    return Err(format!(
                        "refusing to process reparse-point root {}",
                        current.display()
                    ));
                }
                skipped_reparse_points += 1;
                continue;
            }
        }
        is_start = false;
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
    Ok((dirs, files, skipped_reparse_points))
}

/// Recursively pins and hydrates a file or folder tree.
#[cfg(windows)]
pub fn hydrate_recursive(root: &Path, cmd: &Value) -> Result<Value, String> {
    use std::os::windows::io::AsRawHandle;
    let rel = cmd.get("path").and_then(Value::as_str).unwrap_or("");
    let (target, _) = resolve_item_path(root, rel, true)?;
    let (dirs, files, skipped_reparse_points) = collect_subtree(&target)?;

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
        "skippedCount": skipped_reparse_points,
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
    let (dirs, files, skipped_reparse_points) = collect_subtree(&target)?;

    for dir in &dirs {
        let handle = open_metadata_handle(dir)?;
        unsafe {
            CfSetPinState(handle.0, CF_PIN_STATE_UNPINNED, CF_SET_PIN_FLAG_NONE, None)
                .map_err(|e| format!("CfSetPinState dir {}: {e}", dir.display()))?;
        }
    }

    let mut dehydrated_count = 0usize;
    let mut skipped_count = skipped_reparse_points;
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

/// Computes file attributes for online-only placeholders (`FILE_ATTRIBUTE_OFFLINE` on files, `FILE_ATTRIBUTE_DIRECTORY` on dirs).
pub fn online_only_placeholder_attributes(
    is_directory: bool,
    file_attributes: u32,
    directory_attribute: u32,
    offline_attribute: u32,
) -> u32 {
    if is_directory {
        return (file_attributes | directory_attribute) & !offline_attribute;
    }
    (file_attributes & !directory_attribute) | offline_attribute
}

/// Converts Windows FILETIME (100-ns intervals since 1601-01-01) into Unix epoch milliseconds.
pub fn windows_file_time_to_unix_ms(file_time: i64) -> u64 {
    if file_time <= 0 {
        return 0;
    }
    const EPOCH_DIFF_100NS: u64 = 116_444_736_000_000_000;
    let ft = file_time as u64;
    if ft <= EPOCH_DIFF_100NS {
        return 0;
    }
    (ft - EPOCH_DIFF_100NS) / 10_000
}

/// Builds `CF_UPDATE_FLAGS` from `dehydrate` and `mark_in_sync` booleans.
#[cfg(windows)]
pub fn build_update_flags(dehydrate: bool, mark_in_sync: bool) -> CF_UPDATE_FLAGS {
    let mut flags = CF_UPDATE_FLAG_NONE;
    if dehydrate {
        flags |= CF_UPDATE_FLAG_DEHYDRATE;
    }
    if mark_in_sync {
        flags |= CF_UPDATE_FLAG_MARK_IN_SYNC;
    }
    flags
}

#[cfg(windows)]
fn pin_state_label(pin_state: windows::Win32::Storage::CloudFilters::CF_PIN_STATE) -> &'static str {
    if pin_state == CF_PIN_STATE_PINNED {
        return "pinned";
    }
    if pin_state == CF_PIN_STATE_UNPINNED {
        return "unpinned";
    }
    if pin_state == CF_PIN_STATE_EXCLUDED {
        return "excluded";
    }
    "inherit"
}

#[cfg(windows)]
fn read_find_data(full_path: &Path) -> Result<WIN32_FIND_DATAW, String> {
    let wide_path = wide(&full_path.to_string_lossy());
    let mut find_data = WIN32_FIND_DATAW::default();
    let find_handle = unsafe { FindFirstFileW(PCWSTR::from_raw(wide_path.as_ptr()), &mut find_data) }
        .map_err(|error| format!("FindFirstFileW {}: {error}", full_path.display()))?;
    unsafe {
        let _ = FindClose(find_handle);
    }
    Ok(find_data)
}

#[cfg(windows)]
fn file_id_from_handle(handle: HANDLE) -> u64 {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) }.is_ok();
    if !ok {
        return 0;
    }
    ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64)
}

#[cfg(windows)]
fn read_basic_placeholder_info(handle: HANDLE) -> Option<CF_PLACEHOLDER_BASIC_INFO> {
    let mut buf = vec![0u8; std::mem::size_of::<CF_PLACEHOLDER_BASIC_INFO>() + 512];
    let mut returned = 0u32;
    let status = unsafe {
        CfGetPlaceholderInfo(
            handle,
            CF_PLACEHOLDER_INFO_BASIC,
            buf.as_mut_ptr().cast(),
            buf.len() as u32,
            Some(&mut returned),
        )
    };
    if status.is_err() || (returned as usize) < std::mem::size_of::<CF_PLACEHOLDER_BASIC_INFO>() {
        return None;
    }
    Some(unsafe { std::ptr::read_unaligned(buf.as_ptr().cast::<CF_PLACEHOLDER_BASIC_INFO>()) })
}

/// Returns placeholder metadata and hydration/sync state for a SyncRoot-relative path.
#[cfg(windows)]
pub fn get_placeholder_info(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let (full, _) = resolve_item_path(root, rel, true)?;
    if std::fs::symlink_metadata(&full).is_err() {
        return Ok(json!({
            "exists": false,
            "isPlaceholder": false,
            "isDir": false,
            "size": 0,
            "mtimeMs": 0,
            "fileId": "",
            "pinState": "inherit",
            "hydrated": false,
            "inSync": false,
        }));
    }

    let find_data = read_find_data(&full)?;
    let attrs = find_data.dwFileAttributes;
    let is_dir = (attrs & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
    let size = if is_dir {
        0u64
    } else {
        ((find_data.nFileSizeHigh as u64) << 32) | (find_data.nFileSizeLow as u64)
    };
    let ft_write = ((find_data.ftLastWriteTime.dwHighDateTime as i64) << 32)
        | (find_data.ftLastWriteTime.dwLowDateTime as i64);
    let mtime_ms = windows_file_time_to_unix_ms(ft_write);

    let state = unsafe { CfGetPlaceholderStateFromAttributeTag(attrs, find_data.dwReserved0) };
    let is_placeholder = state.contains(CF_PLACEHOLDER_STATE_PLACEHOLDER);

    let handle = open_metadata_handle(&full)?;
    let file_id = file_id_from_handle(handle.0);

    let mut pin_state = "inherit";
    let mut in_sync = false;
    if is_placeholder {
        if let Some(basic) = read_basic_placeholder_info(handle.0) {
            pin_state = pin_state_label(basic.PinState);
            in_sync = basic.InSyncState == CF_IN_SYNC_STATE_IN_SYNC;
        }
    }

    let recall_on_access = (attrs & FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS.0) != 0;
    let offline = (attrs & FILE_ATTRIBUTE_OFFLINE.0) != 0;
    let hydrated = if is_dir {
        true
    } else if is_placeholder {
        !state.contains(CF_PLACEHOLDER_STATE_PARTIAL) && !recall_on_access && !offline
    } else {
        true
    };

    Ok(json!({
        "exists": true,
        "isPlaceholder": is_placeholder,
        "isDir": is_dir,
        "size": size,
        "mtimeMs": mtime_ms,
        "fileId": format!("{file_id:016x}"),
        "pinState": pin_state,
        "hydrated": hydrated,
        "inSync": in_sync,
    }))
}

/// Updates an existing placeholder's metadata, identity, hydration, and in-sync state.
#[cfg(windows)]
pub fn update_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let (full, canonical) = resolve_item_path(root, rel, false)?;
    let wide_path = wide(&full.to_string_lossy());
    let raw_handle = unsafe { CfOpenFileWithOplock(PCWSTR::from_raw(wide_path.as_ptr()), CF_OPEN_FILE_FLAG_NONE) }
        .map_err(|error| format!("CfOpenFileWithOplock {}: {error}", full.display()))?;
    let handle = ProtectedCfHandle(raw_handle);

    let dehydrate = cmd.get("dehydrate").and_then(Value::as_bool).unwrap_or(false);
    let mark_in_sync = cmd.get("markInSync").and_then(Value::as_bool).unwrap_or(false);
    let flags = build_update_flags(dehydrate, mark_in_sync);

    let has_fs_metadata = cmd.get("size").is_some()
        || cmd.get("mtimeMs").is_some()
        || cmd.get("creationTimeMs").is_some();
    let existing_meta = if has_fs_metadata {
        Some(
            std::fs::symlink_metadata(&full)
                .map_err(|error| format!("stat {}: {error}", full.display()))?,
        )
    } else {
        None
    };

    let fs_metadata = existing_meta.map(|meta| {
        let is_dir = meta.is_dir();
        let size = cmd.get("size").and_then(Value::as_u64).unwrap_or_else(|| meta.len());
        let mtime_ms = cmd.get("mtimeMs").and_then(Value::as_u64).unwrap_or(0);
        let creation_ms = cmd
            .get("creationTimeMs")
            .and_then(Value::as_u64)
            .unwrap_or(mtime_ms);
        let creation_ft = unix_ms_to_windows_file_time(creation_ms);
        let write_ft = unix_ms_to_windows_file_time(mtime_ms);
        let attrs = if is_dir {
            FILE_ATTRIBUTE_DIRECTORY.0
        } else {
            FILE_ATTRIBUTE_NORMAL.0
        };
        CF_FS_METADATA {
            BasicInfo: FILE_BASIC_INFO {
                CreationTime: creation_ft,
                LastAccessTime: write_ft,
                LastWriteTime: write_ft,
                FileAttributes: attrs,
                ..Default::default()
            },
            FileSize: if is_dir { 0 } else { size as i64 },
        }
    });

    let identity_string = cmd
        .get("fileIdentity")
        .and_then(Value::as_str)
        .map(canonical_identity)
        .unwrap_or(canonical);
    let identity_bytes = identity_string.as_bytes();
    let pass_identity = cmd.get("fileIdentity").is_some();

    unsafe {
        CfUpdatePlaceholder(
            handle.0,
            fs_metadata.as_ref().map(|meta| meta as *const CF_FS_METADATA),
            if pass_identity {
                Some(identity_bytes.as_ptr().cast())
            } else {
                None
            },
            if pass_identity {
                identity_bytes.len() as u32
            } else {
                0
            },
            None,
            flags,
            None,
            None,
        )
        .map_err(|error| format!("CfUpdatePlaceholder {}: {error}", full.display()))?;
    }

    Ok(json!({
        "updated": true,
        "path": rel,
        "dehydrated": dehydrate,
        "inSync": mark_in_sync,
    }))
}

/// Deletes a file or directory placeholder safely during remote->local reconciliation.
#[cfg(windows)]
pub fn delete_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = field_string(cmd, "path")?;
    let (full, _) = resolve_item_path(root, rel, false)?;
    let Ok(meta) = std::fs::symlink_metadata(&full) else {
        return Ok(json!({
            "deleted": false,
            "path": rel,
            "alreadyMissing": true,
        }));
    };
    if meta.is_dir() {
        std::fs::remove_dir_all(&full)
            .map_err(|error| format!("remove_dir_all {}: {error}", full.display()))?;
    } else {
        std::fs::remove_file(&full)
            .map_err(|error| format!("remove_file {}: {error}", full.display()))?;
    }
    Ok(json!({
        "deleted": true,
        "path": rel,
    }))
}

/// Renames or moves a placeholder and updates its `FileIdentity`.
#[cfg(windows)]
pub fn rename_placeholder(root: &Path, cmd: &Value) -> Result<Value, String> {
    let from_rel = field_string(cmd, "from")?;
    let to_rel = field_string(cmd, "to")?;
    let (from_full, _) = resolve_item_path(root, from_rel, false)?;
    let (to_full, to_canonical) = resolve_item_path(root, to_rel, false)?;

    let parents = parent_directory_chain(to_rel)?;
    if let Some(immediate_parent) = parents.last() {
        ensure_directory_placeholder_chain(root, immediate_parent)?;
    }

    std::fs::rename(&from_full, &to_full).map_err(|error| {
        format!(
            "rename {} -> {}: {error}",
            from_full.display(),
            to_full.display()
        )
    })?;

    if is_cfapi_placeholder(&to_full).unwrap_or(false) {
        update_placeholder_identity(&to_full, &to_canonical)?;
    }

    Ok(json!({
        "renamed": true,
        "from": from_rel,
        "to": to_rel,
    }))
}

#[cfg(windows)]
pub fn shell_notify_event_id(is_dir: bool) -> SHCNE_ID {
    if is_dir {
        return SHCNE_UPDATEDIR;
    }
    SHCNE_UPDATEITEM
}

/// Notifies Windows Explorer to refresh the icon/overlay of a SyncRoot item without flicker.
#[cfg(windows)]
pub fn notify_shell_item(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = cmd.get("path").and_then(Value::as_str).unwrap_or("");
    let (full, _) = resolve_item_path(root, rel, true)?;
    let is_dir = cmd
        .get("isDir")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| full.is_dir());
    let wide_path = wide(&full.to_string_lossy());
    unsafe {
        SHChangeNotify(
            shell_notify_event_id(is_dir),
            SHCNF_PATHW,
            Some(wide_path.as_ptr().cast()),
            None,
        );
    }
    Ok(json!({
        "notified": true,
        "path": rel,
        "isDir": is_dir,
    }))
}

#[cfg(windows)]
fn file_allocation_size(handle: HANDLE) -> u64 {
    let mut std_info = FILE_STANDARD_INFO::default();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileStandardInfo,
            (&mut std_info as *mut FILE_STANDARD_INFO).cast(),
            std::mem::size_of::<FILE_STANDARD_INFO>() as u32,
        )
    }
    .is_ok();
    if !ok || std_info.AllocationSize <= 0 {
        return 0;
    }
    std_info.AllocationSize as u64
}

#[cfg(windows)]
fn relative_path_from_root(root: &Path, full_path: &Path) -> String {
    full_path
        .strip_prefix(root)
        .map(|rel| rel.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| full_path.to_string_lossy().replace('\\', "/"))
}

#[cfg(windows)]
fn collect_file_allocation_stat(root: &Path, file_path: &Path) -> Result<(u64, Option<Value>), String> {
    let find_data = read_find_data(file_path)?;
    let attrs = find_data.dwFileAttributes;
    let state = unsafe { CfGetPlaceholderStateFromAttributeTag(attrs, find_data.dwReserved0) };
    let is_placeholder = state.contains(CF_PLACEHOLDER_STATE_PLACEHOLDER);

    let handle = open_metadata_handle(file_path)?;
    let allocated_bytes = file_allocation_size(handle.0);

    let mut pin_state = "inherit";
    let mut in_sync = false;
    if is_placeholder {
        if let Some(basic) = read_basic_placeholder_info(handle.0) {
            pin_state = pin_state_label(basic.PinState);
            in_sync = basic.InSyncState == CF_IN_SYNC_STATE_IN_SYNC;
        }
    }

    let recall_on_access = (attrs & FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS.0) != 0;
    let offline = (attrs & FILE_ATTRIBUTE_OFFLINE.0) != 0;
    let is_hydrated = if is_placeholder {
        !state.contains(CF_PLACEHOLDER_STATE_PARTIAL) && !recall_on_access && !offline
    } else {
        true
    };

    if !is_hydrated && allocated_bytes == 0 {
        return Ok((0, None));
    }

    let ft_access = ((find_data.ftLastAccessTime.dwHighDateTime as i64) << 32)
        | (find_data.ftLastAccessTime.dwLowDateTime as i64);
    let last_access_ms = windows_file_time_to_unix_ms(ft_access);
    let rel_path = relative_path_from_root(root, file_path);

    Ok((
        allocated_bytes,
        Some(json!({
            "path": rel_path,
            "allocatedBytes": allocated_bytes,
            "lastAccessMs": last_access_ms,
            "pinState": pin_state,
            "inSync": in_sync,
        })),
    ))
}

/// Walks the SyncRoot subtree, summing real NTFS `AllocationSize` and listing hydrated files.
#[cfg(windows)]
pub fn get_disk_allocation_stats(root: &Path, cmd: &Value) -> Result<Value, String> {
    let rel = cmd.get("path").and_then(Value::as_str).unwrap_or("");
    let (target, _) = resolve_item_path(root, rel, true)?;
    let (_, files, skipped_reparse_points) = collect_subtree(&target)?;

    let mut total_allocated_bytes = 0u64;
    let mut hydrated_files = Vec::new();
    for file_path in files {
        let Ok((allocated, maybe_entry)) = collect_file_allocation_stat(root, &file_path) else {
            continue;
        };
        total_allocated_bytes = total_allocated_bytes.saturating_add(allocated);
        if let Some(entry) = maybe_entry {
            hydrated_files.push(entry);
        }
    }

    Ok(json!({
        "totalAllocatedBytes": total_allocated_bytes,
        "hydratedFiles": hydrated_files,
        "skippedCount": skipped_reparse_points,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn convert_reports_already_placeholder_instead_of_reconverting_on_boot() {
        let already = PlaceholderConversion::for_existing_path(true);
        assert_eq!(already, PlaceholderConversion::AlreadyPlaceholder);
        assert_eq!(
            already.to_json("fotos/a.jpg"),
            json!({
                "converted": false,
                "alreadyPlaceholder": true,
                "path": "fotos/a.jpg",
            })
        );

        let converted = PlaceholderConversion::for_existing_path(false);
        assert_eq!(converted, PlaceholderConversion::Converted);
        assert_eq!(
            converted.to_json("fotos/a.jpg"),
            json!({
                "converted": true,
                "alreadyPlaceholder": false,
                "path": "fotos/a.jpg",
            })
        );
    }

    #[test]
    fn convert_file_to_placeholder_checks_placeholder_state_before_rewriting() {
        // CfConvertToPlaceholder digs into the CFAPI driver, which cannot be
        // exercised off Windows; the guard only has to run before the call.
        let source = include_str!("placeholders.rs");
        let body_start = source
            .find("pub fn convert_file_to_placeholder")
            .expect("convert_file_to_placeholder must exist");
        let body = &source[body_start..];
        let guard = body
            .find("is_cfapi_placeholder(&full)")
            .expect("the converter must read the on-disk placeholder state");
        let convert = body
            .find("CfConvertToPlaceholder(")
            .expect("the converter must still convert loose files");
        assert!(
            guard < convert,
            "the placeholder guard must run before CfConvertToPlaceholder"
        );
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

    #[test]
    fn rejects_drive_prefixes_colons_nul_and_absolute_paths() {
        assert!(directory_chain(r"C:\Windows\System32").is_err());
        assert!(directory_chain("C:foo").is_err());
        assert!(directory_chain("a\0b").is_err());
        assert!(parent_directory_chain(r"C:\Windows\System32\cmd.exe").is_err());
        #[cfg(windows)]
        {
            let root = Path::new(r"C:\Temp\TeleVault");
            assert!(resolve_item_path(root, r"C:\Windows\System32", false).is_err());
            assert!(resolve_item_path(root, "C:foo", false).is_err());
            assert!(resolve_item_path(root, r"\\server\share\file", false).is_err());
            assert!(resolve_item_path(root, "docs\0evil", false).is_err());
        }
    }

    #[test]
    fn resolve_item_path_normalizes_absolute_path_inside_sync_root_and_rejects_escapes() {
        let root = Path::new(r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot");
        assert_eq!(
            strip_sync_root_prefix(
                root,
                "C:/Users/admin/AppData/Roaming/TeleVault/SyncRoot/Outros/file [test].mp4"
            ),
            Some("Outros/file [test].mp4")
        );
        assert_eq!(
            strip_sync_root_prefix(
                root,
                r"c:\users\admin\appdata\roaming\televault\syncroot\docs\a.txt"
            ),
            Some(r"docs\a.txt")
        );
        assert_eq!(
            strip_sync_root_prefix(
                root,
                r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRootEvil\a.txt"
            ),
            None
        );
        assert_eq!(
            strip_sync_root_prefix(root, r"C:\Windows\System32\cmd.exe"),
            None
        );
        #[cfg(windows)]
        {
            let (full, canonical) = resolve_item_path(
                root,
                "C:/Users/admin/AppData/Roaming/TeleVault/SyncRoot/Outros/Alex/video [site.com].mp4",
                false,
            )
            .unwrap();
            assert_eq!(canonical, "Outros/Alex/video [site.com].mp4");
            assert_eq!(
                full,
                PathBuf::from(r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot\Outros\Alex\video [site.com].mp4")
            );
            assert!(resolve_item_path(
                root,
                r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot\..\secret.txt",
                false
            )
            .is_err());
            assert!(resolve_item_path(
                root,
                r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRoot\a:stream",
                false
            )
            .is_err());
            assert!(resolve_item_path(
                root,
                r"C:\Users\admin\AppData\Roaming\TeleVault\SyncRootEvil\a.txt",
                false
            )
            .is_err());
            assert!(resolve_item_path(
                root,
                "C:/Users/admin/AppData/Roaming/TeleVault/SyncRoot/a\0b",
                false
            )
            .is_err());
        }
    }

    #[test]
    fn windows_file_time_round_trips_unix_ms() {
        let unix_ms = 1_700_000_000_000u64;
        let ft = unix_ms_to_windows_file_time(unix_ms);
        assert_eq!(windows_file_time_to_unix_ms(ft), unix_ms);
        assert_eq!(windows_file_time_to_unix_ms(0), 0);
    }

    #[cfg(windows)]
    #[test]
    fn build_update_flags_combines_dehydrate_and_mark_in_sync() {
        assert_eq!(build_update_flags(false, false), CF_UPDATE_FLAG_NONE);
        assert_eq!(build_update_flags(true, false), CF_UPDATE_FLAG_DEHYDRATE);
        assert_eq!(build_update_flags(false, true), CF_UPDATE_FLAG_MARK_IN_SYNC);
        assert_eq!(
            build_update_flags(true, true),
            CF_UPDATE_FLAG_DEHYDRATE | CF_UPDATE_FLAG_MARK_IN_SYNC
        );
    }

    #[test]
    fn online_only_attributes_mark_files_offline_and_keep_directories_without_offline() {
        const DIR: u32 = 0x10;
        const OFFLINE: u32 = 0x1000;
        const NORMAL: u32 = 0x80;
        assert_eq!(
            online_only_placeholder_attributes(false, NORMAL, DIR, OFFLINE),
            NORMAL | OFFLINE
        );
        assert_eq!(
            online_only_placeholder_attributes(false, DIR | NORMAL, DIR, OFFLINE),
            NORMAL | OFFLINE
        );
        assert_eq!(
            online_only_placeholder_attributes(true, NORMAL | OFFLINE, DIR, OFFLINE),
            NORMAL | DIR
        );
    }

    #[cfg(windows)]
    #[test]
    fn collect_subtree_walks_nested_directories_without_following_reparse_points() {
        use std::os::windows::fs::symlink_file;

        let root = std::env::temp_dir().join(format!(
            "televault_subtree_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let nested = root.join("level-one").join("level-two");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(root.join("root.txt"), b"root").unwrap();
        std::fs::write(nested.join("nested.txt"), b"nested").unwrap();

        let outside = root.with_extension("outside");
        std::fs::write(&outside, b"outside").unwrap();
        let link_path = nested.join("outside-link.txt");
        symlink_file(&outside, &link_path).expect("create reparse-point fixture");

        let (dirs, files, skipped_count) = collect_subtree(&root).expect("collect nested subtree");
        assert_eq!(
            dirs.len(),
            3,
            "root and both nested directories are collected"
        );
        assert!(files.contains(&root.join("root.txt")));
        assert!(files.contains(&nested.join("nested.txt")));
        assert!(
            !files.contains(&link_path),
            "reparse-point links must not be followed"
        );
        assert_eq!(
            skipped_count, 1,
            "reparse-point descendants must be reported"
        );
        assert!(
            collect_subtree(&link_path).is_err(),
            "a reparse-point root must be rejected"
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_file(&outside);
    }

    #[test]
    fn disk_allocation_stats_collects_real_allocation_size_for_temp_files() {
        let dir = std::env::temp_dir().join(format!(
            "televault_alloc_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("sample.bin");
        std::fs::write(&file_path, vec![0xABu8; 8192]).unwrap();

        #[cfg(windows)]
        {
            let stats = get_disk_allocation_stats(&dir, &json!({})).expect("get_disk_allocation_stats");
            let total = stats["totalAllocatedBytes"].as_u64().unwrap();
            assert!(total >= 8192, "expected >= 8192 allocated bytes, got {total}");
            let files = stats["hydratedFiles"].as_array().unwrap();
            assert_eq!(files.len(), 1);
            assert_eq!(files[0]["path"], "sample.bin");
            assert!(files[0]["allocatedBytes"].as_u64().unwrap() >= 8192);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn shell_notify_selects_dir_or_item_event_without_ambiguity() {
        assert_eq!(shell_notify_event_id(true), SHCNE_UPDATEDIR);
        assert_eq!(shell_notify_event_id(false), SHCNE_UPDATEITEM);
    }

    #[test]
    fn classifies_cloud_reparse_tags_strictly() {
        // IO_REPARSE_TAG_CLOUD and IO_REPARSE_TAG_CLOUD_1..CLOUD_F are allowed.
        for variant in 0u32..=0xF {
            let tag = 0x9000_001A | (variant << 12);
            assert!(is_cloud_reparse_tag(tag), "expected cloud tag 0x{tag:08X} allowed");
        }
        // Symlink, mount point (junction), zero, and unrelated tags are rejected.
        assert!(!is_cloud_reparse_tag(0xA000_000C)); // IO_REPARSE_TAG_SYMLINK
        assert!(!is_cloud_reparse_tag(0xA000_0003)); // IO_REPARSE_TAG_MOUNT_POINT
        assert!(!is_cloud_reparse_tag(0x0000_0000));
        assert!(!is_cloud_reparse_tag(0x8000_001A));
        assert!(!is_cloud_reparse_tag(0x9000_001B));
    }

    #[test]
    fn allows_only_non_symlink_cloud_reparse_entries_for_subtree() {
        assert!(is_allowed_cloud_reparse_entry(false, Some(0x9000_301A))); // CLOUD_3 (SyncRoot)
        assert!(is_allowed_cloud_reparse_entry(false, Some(0x9000_601A))); // CLOUD_6 (dirs/files)
        assert!(is_allowed_cloud_reparse_entry(false, Some(0x9000_001A))); // CLOUD base

        assert!(!is_allowed_cloud_reparse_entry(true, Some(0x9000_601A))); // symlink flag wins
        assert!(!is_allowed_cloud_reparse_entry(false, None)); // unreadable tag fails closed
        assert!(!is_allowed_cloud_reparse_entry(false, Some(0xA000_000C))); // symlink tag
        assert!(!is_allowed_cloud_reparse_entry(false, Some(0xA000_0003))); // junction / mount point
        assert!(!is_allowed_cloud_reparse_entry(false, Some(0x9000_001B))); // unknown tag
    }

    #[cfg(windows)]
    #[test]
    fn file_placeholder_create_flags_include_supersede_and_mark_in_sync() {
        let flags = file_placeholder_create_flags();
        assert!(flags.contains(CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE));
        assert!(flags.contains(CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC));
    }
}
