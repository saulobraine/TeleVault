//! Cloud Files callbacks, request cancellation, RPC placeholder fetch, and SyncRoot lifecycle.

use crate::placeholders::{
    canonical_identity, matches_windows_file_pattern, unix_ms_to_windows_file_time,
};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

fn read_only_action_allowed(action: &str) -> bool {
    matches!(action, "setReadOnlyRoot" | "querySyncRootRegistration" | "getPlaceholderInfo")
}

#[cfg(windows)]
use crate::desktop_ini::ensure_root_desktop_ini;
#[cfg(windows)]
use crate::hydration_pool::{
    aligned_transfer_range, complete_fetch_fallback, copy_correlation_vector, encode_path,
    enqueue_fetch_job, FetchJob,
};
#[cfg(windows)]
use crate::ipc::global_rpc;
#[cfg(windows)]
use crate::placeholders::{
    create_placeholder, convert_file_to_placeholder, dehydrate_placeholder, dehydrate_recursive, delete_placeholder,
    file_placeholder_create_flags, get_disk_allocation_stats, get_placeholder_info, hydrate_placeholder, hydrate_recursive,
    notify_shell_item, online_only_placeholder_attributes, placeholder_metadata,
    rename_placeholder, set_in_sync_state, set_pin_state, update_placeholder,
    update_placeholder_identity, wide, windows_file_time,
};
#[cfg(windows)]
use crate::usn_journal::{query_usn_journal, read_usn_changes};
#[cfg(windows)]
use crate::winrt_sync_root::{
    register_winrt_sync_root, unregister_winrt_sync_root, PROVIDER_GUID, WinrtSyncRootConfig,
};
#[cfg(windows)]
use serde_json::json;
#[cfg(windows)]
use std::ffi::c_void;
#[cfg(windows)]
use std::io::{Read, Write};
#[cfg(windows)]
use std::net::{TcpStream, ToSocketAddrs};
#[cfg(windows)]
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::OnceLock;
#[cfg(windows)]
use std::time::Duration;
#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{NTSTATUS, STATUS_CLOUD_FILE_UNSUCCESSFUL};
#[cfg(windows)]
use windows::Win32::Storage::CloudFilters::*;
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_OFFLINE, FILE_BASIC_INFO,
};

/// Tracks active callback requests by `RequestKey` so cancellation aborts them promptly.
#[derive(Default)]
pub struct RequestCancellationRegistry {
    requests: Mutex<HashMap<i64, Arc<AtomicBool>>>,
}

impl RequestCancellationRegistry {
    pub fn begin(&self, request_key: i64) -> Arc<AtomicBool> {
        let cancelled = Arc::new(AtomicBool::new(false));
        if let Ok(mut requests) = self.requests.lock() {
            requests.insert(request_key, cancelled.clone());
        }
        cancelled
    }

    pub fn cancel(&self, request_key: i64) -> bool {
        let cancelled = match self.requests.lock() {
            Ok(requests) => requests.get(&request_key).cloned(),
            Err(_) => None,
        };
        let Some(flag) = cancelled else {
            return false;
        };
        flag.store(true, Ordering::Release);
        true
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn finish(&self, request_key: i64) {
        if let Ok(mut requests) = self.requests.lock() {
            requests.remove(&request_key);
        }
    }
}

/// Parsed placeholder item returned by Electron's `fetchPlaceholders` RPC.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RpcPlaceholderItem {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub creation_time: u64,
    pub last_write_time: u64,
    pub attributes: u32,
}

/// Parses a single placeholder JSON entry into [`RpcPlaceholderItem`].
fn parse_single_placeholder_item(entry: &Value) -> Option<RpcPlaceholderItem> {
    let name = entry.get("name").and_then(Value::as_str)?;
    if name.is_empty() {
        return None;
    }
    let is_dir = entry.get("isDir").and_then(Value::as_bool).unwrap_or(false);
    let size = entry.get("size").and_then(Value::as_u64).unwrap_or(0);
    let creation_time = entry
        .get("creationTime")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| {
            let ms = entry.get("creationTimeMs").and_then(Value::as_u64).unwrap_or(0);
            unix_ms_to_windows_file_time(ms) as u64
        });
    let last_write_time = entry
        .get("lastWriteTime")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| {
            let ms = entry.get("mtimeMs").and_then(Value::as_u64).unwrap_or(0);
            unix_ms_to_windows_file_time(ms) as u64
        });
    let default_attr = if is_dir { 0x10 } else { 0x80 };
    let attributes = entry
        .get("attributes")
        .and_then(Value::as_u64)
        .map(|v| v as u32)
        .unwrap_or(default_attr);
    Some(RpcPlaceholderItem {
        name: name.to_string(),
        is_dir,
        size,
        creation_time,
        last_write_time,
        attributes,
    })
}

/// Parses an RPC `fetchPlaceholders` reply and filters items by Windows wildcard pattern.
pub fn parse_rpc_placeholder_items(
    reply: &Value,
    pattern: &str,
) -> Result<Vec<RpcPlaceholderItem>, String> {
    if reply.get("ok").and_then(Value::as_bool) == Some(false) {
        let err = reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("fetchPlaceholders RPC returned error");
        return Err(err.to_string());
    }
    let items = reply
        .get("entries")
        .or_else(|| reply.get("items"))
        .and_then(Value::as_array)
        .ok_or("fetchPlaceholders RPC reply missing entries/items array")?;
    let mut parsed = Vec::new();
    for entry in items {
        let Some(item) = parse_single_placeholder_item(entry) else {
            continue;
        };
        if !matches_windows_file_pattern(&item.name, pattern) {
            continue;
        }
        parsed.push(item);
    }
    Ok(parsed)
}

const MAX_SNAPSHOT_DIRS: usize = 50_000;
const MAX_SNAPSHOT_ENTRIES_PER_DIR: usize = 100_000;
const MAX_SNAPSHOT_NAME_LEN: usize = 512;

fn normalize_snapshot_dir(raw: &str) -> Result<String, String> {
    if raw.contains('\0') || raw.contains(':') || raw.starts_with(r"\\") || raw.starts_with("//") {
        return Err("snapshot directory path must be a safe relative path".into());
    }
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err("snapshot directory path must not contain empty or dot segments".into());
        }
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn parse_snapshot_entries(items: &[Value]) -> Result<Vec<RpcPlaceholderItem>, String> {
    if items.len() > MAX_SNAPSHOT_ENTRIES_PER_DIR {
        return Err("snapshot directory exceeds entry limit".into());
    }
    let mut parsed = Vec::with_capacity(items.len());
    for entry in items {
        let Some(item) = parse_single_placeholder_item(entry) else {
            continue;
        };
        if item.name.len() > MAX_SNAPSHOT_NAME_LEN
            || item.name == "."
            || item.name == ".."
            || item.name.contains('/')
            || item.name.contains('\\')
            || item.name.contains('\0')
        {
            return Err("snapshot entry name is invalid".into());
        }
        parsed.push(item);
    }
    Ok(parsed)
}

struct DirectorySnapshotState {
    revision: u64,
    entries_by_dir: HashMap<String, Vec<RpcPlaceholderItem>>,
}

/// In-memory directory listing snapshot served directly from the sidecar so
/// Windows Explorer `fetchPlaceholders` never blocks on the Node upload loop.
#[derive(Default)]
pub struct DirectorySnapshotCache {
    state: RwLock<Option<DirectorySnapshotState>>,
}

impl DirectorySnapshotCache {
    pub fn has_snapshot(&self) -> bool {
        self.state.read().map(|guard| guard.is_some()).unwrap_or(false)
    }

    pub fn lookup(&self, dir_rel: &str, pattern: &str) -> Option<Vec<RpcPlaceholderItem>> {
        let key = normalize_snapshot_dir(dir_rel).ok()?;
        let guard = self.state.read().ok()?;
        let snapshot = guard.as_ref()?;
        let Some(items) = snapshot.entries_by_dir.get(&key) else {
            return Some(Vec::new());
        };
        let filtered = items
            .iter()
            .filter(|item| matches_windows_file_pattern(&item.name, pattern))
            .cloned()
            .collect();
        Some(filtered)
    }

    pub fn apply_update(&self, cmd: &Value) -> Result<Value, String> {
        if cmd.get("clear").and_then(Value::as_bool) == Some(true) {
            let mut guard = self.state.write().map_err(|_| "snapshot lock poisoned")?;
            *guard = None;
            return Ok(json!({ "accepted": true, "cleared": true }));
        }

        let revision = cmd
            .get("revision")
            .and_then(Value::as_u64)
            .ok_or("missing snapshot revision")?;
        let replace = cmd.get("replace").and_then(Value::as_bool).unwrap_or(true);

        let mut incoming = HashMap::new();
        let mut entry_count = 0usize;
        if let Some(directories) = cmd.get("directories").and_then(Value::as_object) {
            if directories.len() > MAX_SNAPSHOT_DIRS {
                return Err("snapshot exceeds directory limit".into());
            }
            for (raw_dir, raw_entries) in directories {
                let key = normalize_snapshot_dir(raw_dir)?;
                let arr = raw_entries
                    .as_array()
                    .ok_or("snapshot directory value must be an array")?;
                let parsed = parse_snapshot_entries(arr)?;
                entry_count = entry_count.saturating_add(parsed.len());
                incoming.insert(key, parsed);
            }
        } else {
            let raw_dir = cmd.get("dir").and_then(Value::as_str).unwrap_or("");
            let key = normalize_snapshot_dir(raw_dir)?;
            let arr = cmd
                .get("entries")
                .and_then(Value::as_array)
                .ok_or("updateDirectoryIndex requires directories object or dir+entries")?;
            let parsed = parse_snapshot_entries(arr)?;
            entry_count = parsed.len();
            incoming.insert(key, parsed);
        }

        let dir_count = incoming.len();
        let mut guard = self.state.write().map_err(|_| "snapshot lock poisoned")?;
        if let Some(current) = guard.as_ref() {
            if revision < current.revision {
                return Ok(json!({
                    "accepted": false,
                    "stale": true,
                    "currentRevision": current.revision,
                    "requestedRevision": revision,
                }));
            }
        }

        if replace {
            *guard = Some(DirectorySnapshotState {
                revision,
                entries_by_dir: incoming,
            });
        } else {
            let state = guard.get_or_insert_with(|| DirectorySnapshotState {
                revision,
                entries_by_dir: HashMap::new(),
            });
            state.revision = revision;
            for (key, entries) in incoming {
                state.entries_by_dir.insert(key, entries);
            }
            if state.entries_by_dir.len() > MAX_SNAPSHOT_DIRS {
                return Err("snapshot exceeds directory limit".into());
            }
        }

        Ok(json!({
            "accepted": true,
            "revision": revision,
            "directories": dir_count,
            "entries": entry_count,
            "replace": replace,
        }))
    }
}

/// Derives the SyncRoot-relative canonical path from Windows callback volume/normalized paths.
pub fn relative_path_from_callback(
    root: &Path,
    volume_dos_name: &str,
    normalized_path: &str,
) -> Option<String> {
    let root_norm = root.to_string_lossy().replace('/', "\\");
    let root_trimmed = root_norm.trim_end_matches('\\');
    let root_lower = root_trimmed.to_ascii_lowercase();

    let norm_slashes = normalized_path.replace('/', "\\");
    let candidates = build_path_candidates(volume_dos_name, &norm_slashes, root_trimmed);

    for candidate in candidates {
        let cand_lower = candidate.to_ascii_lowercase();
        if cand_lower == root_lower {
            return None;
        }
        let prefix = format!("{root_lower}\\");
        if cand_lower.starts_with(&prefix) {
            let suffix = &candidate[prefix.len()..];
            let canonical = canonical_identity(suffix);
            if !canonical.is_empty() {
                return Some(canonical);
            }
        }
    }
    None
}

fn build_path_candidates(volume_dos_name: &str, norm_slashes: &str, root_trimmed: &str) -> Vec<String> {
    let mut candidates = vec![norm_slashes.to_string()];
    if !volume_dos_name.is_empty() && norm_slashes.starts_with('\\') {
        candidates.push(format!("{}{}", volume_dos_name.trim_end_matches('\\'), norm_slashes));
    }
    if let Some((drive, _)) = root_trimmed.split_once(':') {
        if norm_slashes.starts_with('\\') && drive.len() == 1 {
            candidates.push(format!("{drive}:{norm_slashes}"));
        }
    }
    candidates
}

#[cfg(windows)]
const SYNC_ROOT_IDENTITY: &[u8] = b"TeleVaultSyncRoot";

/// Provider vazio significa leitura truncada de CfGetSyncRootInfoByPath
/// (visto em producao: "already registered by another provider ()"), nao um
/// dono estrangeiro. So rejeita quem se identifica como outro provider E
/// nao carrega a nossa identidade.
#[cfg(windows)]
fn registration_owned_by_other(provider: &str, identity: &[u8]) -> bool {
  !provider.is_empty()
    && provider != "TeleVault"
    && provider != "TeleVaultSyncRoot"
    && identity != SYNC_ROOT_IDENTITY
}
#[cfg(windows)]
const FETCH_PLACEHOLDER_BATCH: usize = 200;

#[cfg(windows)]
struct CallbackConfig {
    root: PathBuf,
    base_url: String,
    token: String,
}

#[cfg(windows)]
struct RegisteredRoot {
    connection: Option<CF_CONNECTION_KEY>,
    _config: Box<CallbackConfig>,
}

const FETCH_PLACEHOLDERS_RPC_TIMEOUT: Duration = Duration::from_millis(15_000);
const FETCH_PLACEHOLDERS_ERROR_BACKOFF: Duration = Duration::from_millis(5000);
const MAX_FETCH_BACKOFF_ENTRIES: usize = 1024;

#[derive(Default)]
struct FetchBackoff {
    failures: Mutex<HashMap<String, std::time::Instant>>,
}

impl FetchBackoff {
    fn key(dir: &str) -> String {
        dir.trim().to_ascii_lowercase()
    }

    fn is_in_backoff(&self, dir: &str, now: std::time::Instant, cooldown: Duration) -> bool {
        let key = Self::key(dir);
        let Ok(mut map) = self.failures.lock() else {
            return false;
        };
        let Some(failed_at) = map.get(&key).copied() else {
            return false;
        };
        if now.saturating_duration_since(failed_at) < cooldown {
            return true;
        }
        map.remove(&key);
        false
    }

    fn record_failure(&self, dir: &str, now: std::time::Instant, cooldown: Duration) {
        let key = Self::key(dir);
        let Ok(mut map) = self.failures.lock() else {
            return;
        };
        map.retain(|_, failed_at| now.saturating_duration_since(*failed_at) < cooldown);
        if !map.contains_key(&key) && map.len() >= MAX_FETCH_BACKOFF_ENTRIES {
            if let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, failed_at)| *failed_at)
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }
        map.insert(key, now);
    }

    fn record_success(&self, dir: &str) {
        if let Ok(mut map) = self.failures.lock() {
            map.remove(&Self::key(dir));
        }
    }
}

#[cfg(windows)]
static REGISTERED: OnceLock<Mutex<Option<RegisteredRoot>>> = OnceLock::new();
#[cfg(windows)]
static ACTIVE_PLACEHOLDER_FETCHES: OnceLock<RequestCancellationRegistry> = OnceLock::new();
#[cfg(windows)]
static FETCH_PLACEHOLDER_BACKOFF: OnceLock<FetchBackoff> = OnceLock::new();
#[cfg(windows)]
static DIRECTORY_SNAPSHOT: OnceLock<DirectorySnapshotCache> = OnceLock::new();
#[cfg(windows)]
static ACTIVE_FETCHES: OnceLock<Mutex<HashMap<i64, Arc<AtomicBool>>>> = OnceLock::new();

#[cfg(windows)]
fn registered() -> &'static Mutex<Option<RegisteredRoot>> {
    REGISTERED.get_or_init(|| Mutex::new(None))
}

#[cfg(windows)]
fn active_placeholder_fetches() -> &'static RequestCancellationRegistry {
    ACTIVE_PLACEHOLDER_FETCHES.get_or_init(RequestCancellationRegistry::default)
}

#[cfg(windows)]
fn fetch_placeholder_backoff() -> &'static FetchBackoff {
    FETCH_PLACEHOLDER_BACKOFF.get_or_init(FetchBackoff::default)
}

#[cfg(windows)]
fn directory_snapshot() -> &'static DirectorySnapshotCache {
    DIRECTORY_SNAPSHOT.get_or_init(DirectorySnapshotCache::default)
}

#[cfg(windows)]
pub fn active_fetches() -> &'static Mutex<HashMap<i64, Arc<AtomicBool>>> {
    ACTIVE_FETCHES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(windows)]
struct RequestCancellationGuard<'a> {
    registry: &'a RequestCancellationRegistry,
    request_key: i64,
}

#[cfg(windows)]
impl Drop for RequestCancellationGuard<'_> {
    fn drop(&mut self) {
        self.registry.finish(self.request_key);
    }
}

#[cfg(windows)]
fn field_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field: {key}"))
}

#[cfg(windows)]
fn validate_local_url(url: &str) -> Result<(), String> {
    let authority = url
        .strip_prefix("http://")
        .ok_or("DriveServer URL must use http")?
        .split('/')
        .next()
        .unwrap_or("");
    let host = authority.rsplit_once(':').map(|(h, _)| h).unwrap_or(authority);
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return Err("DriveServer URL must target loopback".into());
    }
    Ok(())
}

#[cfg(windows)]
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
    if result.is_err() {
        return None;
    }
    let info = unsafe { &*buffer.as_ptr().cast::<CF_SYNC_ROOT_STANDARD_INFO>() };
    let name_len = info
        .ProviderName
        .iter()
        .position(|c| *c == 0)
        .unwrap_or(info.ProviderName.len());
    let provider_name = String::from_utf16_lossy(&info.ProviderName[..name_len]);
    let identity_len = info.SyncRootIdentityLength as usize;
    let identity_start = std::mem::offset_of!(CF_SYNC_ROOT_STANDARD_INFO, SyncRootIdentity);
    let bytes = buffer_len as usize;
    if identity_len > bytes.saturating_sub(identity_start) {
        return None;
    }
    let identity_ptr = unsafe { (buffer.as_ptr().cast::<u8>()).add(identity_start) };
    let identity = unsafe { std::slice::from_raw_parts(identity_ptr, identity_len) }.to_vec();
    Some((provider_name, identity))
}

#[cfg(windows)]
fn read_only_probe_mode() -> bool {
    std::env::var_os("TELEVAULT_CFAPI_READ_ONLY").as_deref() == Some(std::ffi::OsStr::new("1"))
}

#[cfg(windows)]
fn set_read_only_root(cmd: &Value) -> Result<Value, String> {
    if !read_only_probe_mode() {
        return Err("read-only probe root is available only in read-only sidecar mode".into());
    }
    let root = PathBuf::from(field_string(cmd, "path")?);
    if !root.is_absolute() || !root.is_dir() || root.to_string_lossy().starts_with("\\\\") {
        return Err("read-only probe root must be an existing local directory".into());
    }
    let mut current = registered().lock().map_err(|_| "registration lock poisoned")?;
    if current.is_some() {
        return Err("a root is already configured in this sidecar".into());
    }
    *current = Some(RegisteredRoot {
        connection: None,
        _config: Box::new(CallbackConfig {
            root: root.clone(),
            base_url: String::new(),
            token: String::new(),
        }),
    });
    Ok(json!({ "readOnly": true }))
}

/// Completes the two-layer SyncRoot registration as one fail-closed transaction.
/// CfAPI registration is performed by the caller before entering this helper.
fn complete_sync_root_registration<T>(
    register_winrt: impl FnOnce() -> Result<(), String>,
    connect_cfapi: impl FnOnce() -> Result<T, String>,
    rollback_winrt: impl FnOnce() -> Result<(), String>,
    rollback_cfapi: impl FnOnce() -> Result<(), String>,
) -> Result<T, String> {
    if let Err(error) = register_winrt() {
        let rollback = rollback_cfapi();
        return Err(match rollback {
            Ok(()) => format!("WinRT SyncRoot registration failed: {error}; CfAPI registration rolled back"),
            Err(rollback_error) => format!(
                "WinRT SyncRoot registration failed: {error}; CfAPI rollback also failed: {rollback_error}"
            ),
        });
    }

    match connect_cfapi() {
        Ok(connection) => Ok(connection),
        Err(error) => {
            let winrt_rollback = rollback_winrt();
            let cfapi_rollback = rollback_cfapi();
            let mut details = format!("CfConnectSyncRoot failed: {error}");
            if let Err(rollback_error) = winrt_rollback {
                details.push_str(&format!("; WinRT rollback failed: {rollback_error}"));
            }
            if let Err(rollback_error) = cfapi_rollback {
                details.push_str(&format!("; CfAPI rollback failed: {rollback_error}"));
            }
            Err(details)
        }
    }
}

#[cfg(windows)]
fn unregister_cfapi_root(root_wide: &[u16]) -> Result<(), String> {
    unsafe {
        CfUnregisterSyncRoot(PCWSTR::from_raw(root_wide.as_ptr()))
            .map_err(|e| format!("CfUnregisterSyncRoot rollback: {e}"))
    }
}

#[cfg(windows)]
fn register(cmd: &Value) -> Result<Value, String> {
    if read_only_probe_mode() {
        return Err("read-only sidecar refuses SyncRoot registration".into());
    }
    let root = PathBuf::from(field_string(cmd, "path")?);
    let base_url = field_string(cmd, "driveServerUrl")?.trim_end_matches('/').to_owned();
    let token = field_string(cmd, "token")?.to_owned();
    let icon_resource = field_string(cmd, "iconResource")?.to_owned();
    let display_name = cmd
        .get("displayName")
        .and_then(Value::as_str)
        .unwrap_or("TeleVault")
        .to_owned();
    let version_str = cmd
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("1.0.0")
        .to_owned();
    let thumbnail_provider_clsid = cmd
        .get("thumbnailProviderClsid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let custom_state_handler_clsid = cmd
        .get("customStateHandlerClsid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    validate_local_url(&base_url)?;
    std::fs::create_dir_all(&root).map_err(|e| format!("create SyncRoot: {e}"))?;

    let mut current = registered().lock().map_err(|_| "registration lock poisoned")?;
    if current.is_some() {
        return Err("a SyncRoot is already registered in this sidecar".into());
    }

    let provider_name = wide("TeleVault");
    let provider_version = wide(&version_str);
    let mut registration = CF_SYNC_REGISTRATION::default();
    registration.StructSize = std::mem::size_of::<CF_SYNC_REGISTRATION>() as u32;
    registration.ProviderName = PCWSTR::from_raw(provider_name.as_ptr());
    registration.ProviderVersion = PCWSTR::from_raw(provider_version.as_ptr());
    registration.SyncRootIdentity = SYNC_ROOT_IDENTITY.as_ptr().cast();
    registration.SyncRootIdentityLength = SYNC_ROOT_IDENTITY.len() as u32;
    registration.ProviderId = PROVIDER_GUID;

    let policies = CF_SYNC_POLICIES {
        StructSize: std::mem::size_of::<CF_SYNC_POLICIES>() as u32,
        Hydration: CF_HYDRATION_POLICY {
            Primary: CF_HYDRATION_POLICY_FULL,
            Modifier: CF_HYDRATION_POLICY_MODIFIER(0),
        },
        Population: CF_POPULATION_POLICY {
            Primary: CF_POPULATION_POLICY_PARTIAL,
            Modifier: CF_POPULATION_POLICY_MODIFIER(0),
        },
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
            if registration_owned_by_other(&provider, &identity) {
                return Err(format!(
                    "SyncRoot path is already registered by another provider ({provider})"
                ));
            }
            CF_REGISTER_FLAG_UPDATE
        }
        None => CF_REGISTER_FLAGS(0),
    };
    unsafe {
        CfRegisterSyncRoot(
            PCWSTR::from_raw(root_wide.as_ptr()),
            &registration,
            &policies,
            register_flags,
        )
        .map_err(|e| format!("CfRegisterSyncRoot: {e}"))?;
    }

    let winrt_config = WinrtSyncRootConfig {
        root_path: root.to_string_lossy().into_owned(),
        display_name,
        icon_resource,
        version: version_str,
        identity: SYNC_ROOT_IDENTITY.to_vec(),
        thumbnail_provider_clsid,
        custom_state_handler_clsid,
    };

    let callbacks = [
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_FETCH_DATA,
            Callback: Some(fetch_data),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_VALIDATE_DATA,
            Callback: Some(validate_data),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS,
            Callback: Some(fetch_placeholders),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_CANCEL_FETCH_PLACEHOLDERS,
            Callback: Some(cancel_fetch_placeholders),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_CANCEL_FETCH_DATA,
            Callback: Some(cancel_fetch_data),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_FILE_OPEN_COMPLETION,
            Callback: Some(notify_file_open_completion),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_FILE_CLOSE_COMPLETION,
            Callback: Some(notify_file_close_completion),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_DEHYDRATE,
            Callback: Some(notify_dehydrate),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_DEHYDRATE_COMPLETION,
            Callback: Some(notify_dehydrate_completion),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_DELETE,
            Callback: Some(notify_delete),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_DELETE_COMPLETION,
            Callback: Some(notify_delete_completion),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_RENAME,
            Callback: Some(notify_rename),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NOTIFY_RENAME_COMPLETION,
            Callback: Some(notify_rename_completion),
        },
        CF_CALLBACK_REGISTRATION {
            Type: CF_CALLBACK_TYPE_NONE,
            Callback: None,
        },
    ];
    let config = Box::new(CallbackConfig {
        root: root.clone(),
        base_url,
        token,
    });
    let callback_context = (&*config as *const CallbackConfig).cast::<c_void>();
    let connection = complete_sync_root_registration(
        || register_winrt_sync_root(&winrt_config),
        || unsafe {
            CfConnectSyncRoot(
                PCWSTR::from_raw(root_wide.as_ptr()),
                callbacks.as_ptr(),
                Some(callback_context),
                CF_CONNECT_FLAGS(0),
            )
            .map_err(|e| format!("CfConnectSyncRoot: {e}"))
        },
        unregister_winrt_sync_root,
        || unregister_cfapi_root(&root_wide),
    )?;
    *current = Some(RegisteredRoot {
        connection: Some(connection),
        _config: config,
    });
    Ok(json!({ "registered": true, "path": root }))
}

#[cfg(windows)]
fn disconnect_root_with<F>(
    slot: &Mutex<Option<RegisteredRoot>>,
    expected_root: Option<&Path>,
    disconnect_fn: F,
) -> Result<(), String>
where
    F: FnOnce(CF_CONNECTION_KEY) -> Result<(), String>,
{
    let mut taken = {
        let mut guard = slot.lock().map_err(|_| "registration lock poisoned")?;
        if let (Some(expected), Some(active)) = (expected_root, guard.as_ref()) {
            if active._config.root != expected {
                return Err("refusing to unregister a different active SyncRoot".into());
            }
        }
        guard.take()
    };

    let Some(mut root) = taken.take() else {
        return Ok(());
    };
    let Some(connection) = root.connection.take() else {
        return Ok(());
    };

    // Call CfDisconnectSyncRoot with the MutexGuard dropped so callbacks in flight
    // never deadlock; `root._config` stays alive on this frame until disconnect returns.
    if let Err(err) = disconnect_fn(connection) {
        root.connection = Some(connection);
        if let Ok(mut guard) = slot.lock() {
            if guard.is_none() {
                *guard = Some(root);
            }
        }
        return Err(err);
    }
    Ok(())
}

#[cfg(windows)]
fn cf_disconnect_sync_root(connection: CF_CONNECTION_KEY) -> Result<(), String> {
    unsafe { CfDisconnectSyncRoot(connection) }.map_err(|e| format!("CfDisconnectSyncRoot: {e}"))
}

#[cfg(windows)]
fn disconnect() -> Result<Value, String> {
    disconnect_root_with(registered(), None, cf_disconnect_sync_root)?;
    Ok(json!({ "connected": false }))
}

#[cfg(windows)]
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

#[cfg(windows)]
fn remove_sync_root(cmd: &Value) -> Result<Value, String> {
    let root_path = PathBuf::from(field_string(cmd, "path")?);
    let root_wide = wide(&root_path.to_string_lossy());
    let existing = existing_sync_root(&root_wide);
    if let Some((provider, identity)) = existing {
        if registration_owned_by_other(&provider, &identity) {
            return Err(format!(
                "refusing to unregister a root owned by another provider ({provider})"
            ));
        }
    } else {
        return Ok(json!({ "removed": false }));
    }

    disconnect_root_with(registered(), Some(&root_path), cf_disconnect_sync_root)?;
    unsafe {
        CfUnregisterSyncRoot(PCWSTR::from_raw(root_wide.as_ptr()))
            .map_err(|e| format!("CfUnregisterSyncRoot: {e}"))?;
    }
    let _ = unregister_winrt_sync_root();
    Ok(json!({ "removed": true }))
}

#[cfg(windows)]
fn with_registered_root<T>(f: impl FnOnce(&Path) -> Result<T, String>) -> Result<T, String> {
    let current = registered().lock().map_err(|_| "registration lock poisoned")?;
    let root = current.as_ref().ok_or("SyncRoot is not registered")?;
    f(&root._config.root)
}

/// Dispatches an inbound host JSON command to the appropriate CFAPI handler.
#[cfg(windows)]
pub fn execute_command(cmd: &Value) -> Result<Value, String> {
    let action = field_string(cmd, "action")?;
    if read_only_probe_mode() && !read_only_action_allowed(action) {
        return Err("read-only sidecar rejects mutating or unrelated commands".into());
    }
    match action {
        "setReadOnlyRoot" => set_read_only_root(cmd),
        "registerSyncRoot" => register(cmd),
        "disconnectSyncRoot" | "unregisterSyncRoot" => disconnect(),
        "querySyncRootRegistration" => query_sync_root(cmd),
        "removeSyncRoot" => remove_sync_root(cmd),
        "createPlaceholder" => with_registered_root(|root| create_placeholder(root, cmd)),
        "convertFileToPlaceholder" => with_registered_root(|root| convert_file_to_placeholder(root, cmd)),
        "setInSyncState" => with_registered_root(|root| set_in_sync_state(root, cmd)),
        "setPinState" | "pin" | "unpin" => with_registered_root(|root| set_pin_state(root, cmd)),
        "hydratePlaceholder" | "pinFile" => {
            with_registered_root(|root| hydrate_placeholder(root, cmd))
        }
        "dehydratePlaceholder" | "dehydrate" => {
            with_registered_root(|root| dehydrate_placeholder(root, cmd))
        }
        "hydrateRecursive" => with_registered_root(|root| hydrate_recursive(root, cmd)),
        "dehydrateRecursive" => with_registered_root(|root| dehydrate_recursive(root, cmd)),
        "getPlaceholderInfo" => with_registered_root(|root| get_placeholder_info(root, cmd)),
        "updatePlaceholder" => with_registered_root(|root| update_placeholder(root, cmd)),
        "deletePlaceholder" => with_registered_root(|root| delete_placeholder(root, cmd)),
        "renamePlaceholder" => with_registered_root(|root| rename_placeholder(root, cmd)),
        "notifyShellItem" => with_registered_root(|root| notify_shell_item(root, cmd)),
        "ensureRootDesktopIni" => {
            let fallback_root = registered()
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(|root| root._config.root.clone()));
            ensure_root_desktop_ini(cmd, fallback_root.as_deref())
        }
        "reportSyncStatus" => report_sync_status(cmd),
        "updateDirectoryIndex" => directory_snapshot().apply_update(cmd),
        "getDiskAllocationStats" => dispatch_disk_allocation_stats(cmd),
        "queryUsnJournal" => {
            let fallback_root = registered()
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(|root| root._config.root.clone()));
            query_usn_journal(cmd, fallback_root.as_deref())
        }
        "readUsnChanges" => {
            let fallback_root = registered()
                .lock()
                .ok()
                .and_then(|guard| guard.as_ref().map(|root| root._config.root.clone()));
            read_usn_changes(cmd, fallback_root.as_deref())
        }
        _ => Err("unsupported sidecar action".into()),
    }
}

#[cfg(windows)]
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

#[cfg(windows)]
unsafe fn param_size<T>() -> u32 {
    (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous) + std::mem::size_of::<T>()) as u32
}

#[cfg(windows)]
unsafe fn read_file_identity(info: &CF_CALLBACK_INFO) -> Option<String> {
    if info.FileIdentity.is_null() || info.FileIdentityLength == 0 {
        return None;
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(info.FileIdentity.cast::<u8>(), info.FileIdentityLength as usize) };
    std::str::from_utf8(bytes).ok().map(canonical_identity)
}

#[cfg(windows)]
unsafe fn resolve_callback_rel_path(info: &CF_CALLBACK_INFO) -> Option<String> {
    if !info.CallbackContext.is_null() && !info.NormalizedPath.is_null() {
        let runtime = unsafe { &*(info.CallbackContext.cast::<CallbackConfig>()) };
        let vol = if info.VolumeDosName.is_null() {
            String::new()
        } else {
            unsafe { info.VolumeDosName.to_string() }.unwrap_or_default()
        };
        if let Ok(norm) = unsafe { info.NormalizedPath.to_string() } {
            if let Some(rel) = relative_path_from_callback(&runtime.root, &vol, &norm) {
                return Some(rel);
            }
        }
    }
    unsafe { read_file_identity(info) }
}

#[cfg(windows)]
unsafe extern "system" fn notify_file_open_completion(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() {
            return;
        }
        let info = &*info;
        if let Some(path) = resolve_callback_rel_path(info) {
            global_rpc().emit_event("fileOpenCompletion", json!({ "path": path }));
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn notify_file_close_completion(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() {
            return;
        }
        let info = &*info;
        let params = &*params;
        let deleted = params
            .Anonymous
            .CloseCompletion
            .Flags
            .contains(CF_CALLBACK_CLOSE_COMPLETION_FLAG_DELETED);
        if let Some(path) = resolve_callback_rel_path(info) {
            global_rpc().emit_event(
                "fileClosed",
                json!({ "path": path, "modified": !deleted, "deleted": deleted }),
            );
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn notify_dehydrate(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() {
            return;
        }
        let info = &*info;
        let mut operation = ack_info(info, CF_OPERATION_TYPE_ACK_DEHYDRATE);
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
                    CompletionStatus: NTSTATUS(0),
                    FileIdentity: identity.unwrap_or(std::ptr::null()),
                    FileIdentityLength: if identity.is_some() {
                        info.FileIdentityLength
                    } else {
                        0
                    },
                },
            },
        };
        if let Err(e) = CfExecute(&mut operation, &mut parameters) {
            eprintln!("CfExecute ACK_DEHYDRATE failed: {e}");
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn notify_dehydrate_completion(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() {
            return;
        }
        let info = &*info;
        let params = &*params;
        let flags = params.Anonymous.DehydrateCompletion.Flags;
        if let Some(path) = resolve_callback_rel_path(info) {
            global_rpc().emit_event(
                "dehydrateCompleted",
                json!({
                    "path": path,
                    "dehydrated": flags.contains(CF_CALLBACK_DEHYDRATE_COMPLETION_FLAG_DEHYDRATED),
                    "background": flags.contains(CF_CALLBACK_DEHYDRATE_COMPLETION_FLAG_BACKGROUND),
                }),
            );
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn notify_delete(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() {
            return;
        }
        let info = &*info;
        if let Some(path) = resolve_callback_rel_path(info) {
            global_rpc().emit_event("deleteNotify", json!({ "path": path }));
        }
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

#[cfg(windows)]
unsafe extern "system" fn notify_delete_completion(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() {
            return;
        }
        let info = &*info;
        if let Some(path) = resolve_callback_rel_path(info) {
            global_rpc().emit_event("deleteCompleted", json!({ "path": path }));
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn notify_rename(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() {
            return;
        }
        let info = &*info;
        let params = &*params;
        let old_path = resolve_callback_rel_path(info);
        let target_raw = if params.Anonymous.Rename.TargetPath.is_null() {
            None
        } else {
            params.Anonymous.Rename.TargetPath.to_string().ok()
        };
        if let Some(path) = old_path {
            global_rpc().emit_event(
                "renameNotify",
                json!({ "path": path, "targetPath": target_raw }),
            );
        }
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

#[cfg(windows)]
unsafe extern "system" fn notify_rename_completion(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() || (*info).CallbackContext.is_null() {
            return;
        }
        let info = &*info;
        let params = &*params;
        let runtime = &*(info.CallbackContext.cast::<CallbackConfig>());
        let vol = if info.VolumeDosName.is_null() {
            String::new()
        } else {
            info.VolumeDosName.to_string().unwrap_or_default()
        };

        let old_from_identity = read_file_identity(info);
        let old_from_source = if params.Anonymous.RenameCompletion.SourcePath.is_null() {
            None
        } else {
            params
                .Anonymous
                .RenameCompletion
                .SourcePath
                .to_string()
                .ok()
                .and_then(|src| relative_path_from_callback(&runtime.root, &vol, &src))
        };
        let old_path = old_from_identity.or(old_from_source);

        let new_path = if info.NormalizedPath.is_null() {
            None
        } else {
            info.NormalizedPath
                .to_string()
                .ok()
                .and_then(|norm| relative_path_from_callback(&runtime.root, &vol, &norm))
        };

        let mut identity_updated = false;
        let mut is_dir = false;
        if let Some(ref rel_new) = new_path {
            let full_new = runtime.root.join(rel_new.replace('/', "\\"));
            is_dir = std::fs::symlink_metadata(&full_new)
                .map(|m| m.is_dir())
                .unwrap_or(false);
            match update_placeholder_identity(&full_new, rel_new) {
                Ok(()) => identity_updated = true,
                Err(err) => eprintln!("NOTIFY_RENAME_COMPLETION update identity failed: {err}"),
            }
        }

        global_rpc().emit_event(
            "renameCompleted",
            json!({
                "fromPath": old_path,
                "path": new_path,
                "isDir": is_dir,
                "identityUpdated": identity_updated,
            }),
        );
    });
}

#[cfg(windows)]
struct PlaceholderEntry {
    name: Vec<u16>,
    identity: Vec<u8>,
    metadata: CF_FS_METADATA,
}

#[cfg(windows)]
unsafe extern "system" fn cancel_fetch_placeholders(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() {
            return;
        }
        let info = &*info;
        active_placeholder_fetches().cancel(info.RequestKey);
    });
}

#[cfg(windows)]
unsafe fn transfer_placeholder_batch(
    info: &CF_CALLBACK_INFO,
    total_count: usize,
    entries: &[PlaceholderEntry],
    disable_on_demand: bool,
    status: NTSTATUS,
) {
    let mut infos: Vec<CF_PLACEHOLDER_CREATE_INFO> = entries
        .iter()
        .map(|entry| CF_PLACEHOLDER_CREATE_INFO {
            RelativeFileName: PCWSTR::from_raw(entry.name.as_ptr()),
            FsMetadata: entry.metadata,
            FileIdentity: entry.identity.as_ptr().cast(),
            FileIdentityLength: entry.identity.len() as u32,
            Flags: file_placeholder_create_flags(),
            ..Default::default()
        })
        .collect();

    let flags = if disable_on_demand {
        CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_DISABLE_ON_DEMAND_POPULATION
    } else {
        CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_NONE
    };
    let mut operation = unsafe { ack_info(info, CF_OPERATION_TYPE_TRANSFER_PLACEHOLDERS) };
    let mut parameters = CF_OPERATION_PARAMETERS {
        ParamSize: unsafe { param_size::<CF_OPERATION_PARAMETERS_0_4>() },
        Anonymous: CF_OPERATION_PARAMETERS_0 {
            TransferPlaceholders: CF_OPERATION_PARAMETERS_0_4 {
                Flags: flags,
                CompletionStatus: status,
                PlaceholderTotalCount: total_count as i64,
                PlaceholderArray: if infos.is_empty() {
                    std::ptr::null_mut()
                } else {
                    infos.as_mut_ptr()
                },
                PlaceholderCount: infos.len() as u32,
                EntriesProcessed: 0,
            },
        },
    };
    if let Err(e) = unsafe { CfExecute(&mut operation, &mut parameters) } {
        eprintln!("CfExecute TRANSFER_PLACEHOLDERS failed: {e}");
    }
}

#[cfg(windows)]
unsafe extern "system" fn fetch_placeholders(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() {
            return;
        }
        let info = &*info;
        let params = &*params;
        let registry = active_placeholder_fetches();
        let cancelled = registry.begin(info.RequestKey);
        let _request = RequestCancellationGuard {
            registry,
            request_key: info.RequestKey,
        };

        let pattern = if params.Anonymous.FetchPlaceholders.Pattern.is_null() {
            String::new()
        } else {
            params
                .Anonymous
                .FetchPlaceholders
                .Pattern
                .to_string()
                .unwrap_or_default()
        };
        let pattern = pattern.trim();
        let dir_rel = resolve_callback_rel_path(info).unwrap_or_default();
        let backoff = fetch_placeholder_backoff();

        // Fast path: serve directly from the sidecar's in-memory snapshot (<1 ms,
        // zero wait on the Node event loop even during heavy parallel uploads).
        let rpc_items = if let Some(snapshot_items) = directory_snapshot().lookup(&dir_rel, pattern) {
            backoff.record_success(&dir_rel);
            snapshot_items
        } else {
            if !dir_rel.is_empty()
                && backoff.is_in_backoff(&dir_rel, std::time::Instant::now(), FETCH_PLACEHOLDERS_ERROR_BACKOFF)
            {
                transfer_placeholder_batch(info, 0, &[], false, STATUS_CLOUD_FILE_UNSUCCESSFUL);
                return;
            }

            let rpc_reply = match global_rpc().call_rpc(
                "fetchPlaceholders",
                json!({ "dir": dir_rel, "pattern": pattern }),
                // Watchdog sized above normal host listing contention while still
                // preventing Explorer from hanging indefinitely on a dead host.
                FETCH_PLACEHOLDERS_RPC_TIMEOUT,
                Some(&cancelled),
            ) {
                Ok(reply) => reply,
                Err(err) => {
                    // Never lock root "" into backoff on a transient timeout.
                    if !cancelled.load(Ordering::Acquire) && !dir_rel.is_empty() {
                        backoff.record_failure(
                            &dir_rel,
                            std::time::Instant::now(),
                            FETCH_PLACEHOLDERS_ERROR_BACKOFF,
                        );
                    }
                    eprintln!("fetchPlaceholders RPC failed: {err}");
                    transfer_placeholder_batch(info, 0, &[], false, STATUS_CLOUD_FILE_UNSUCCESSFUL);
                    return;
                }
            };

            if cancelled.load(Ordering::Acquire) {
                return;
            }

            match parse_rpc_placeholder_items(&rpc_reply, pattern) {
                Ok(items) => {
                    backoff.record_success(&dir_rel);
                    items
                }
                Err(err) => {
                    if !dir_rel.is_empty() {
                        backoff.record_failure(
                            &dir_rel,
                            std::time::Instant::now(),
                            FETCH_PLACEHOLDERS_ERROR_BACKOFF,
                        );
                    }
                    eprintln!("fetchPlaceholders parse failed: {err}");
                    transfer_placeholder_batch(info, 0, &[], false, STATUS_CLOUD_FILE_UNSUCCESSFUL);
                    return;
                }
            }
        };

        let full_listing = pattern.is_empty() || pattern == "*";
        if rpc_items.is_empty() {
            transfer_placeholder_batch(info, 0, &[], full_listing, NTSTATUS(0));
            return;
        }

        let mut entries = Vec::with_capacity(rpc_items.len());
        for item in rpc_items {
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            let rel = if dir_rel.is_empty() {
                item.name.clone()
            } else {
                format!("{}/{}", dir_rel, item.name)
            };
            let (raw_attributes, size) = placeholder_metadata(
                item.is_dir,
                item.size,
                item.attributes,
                FILE_ATTRIBUTE_DIRECTORY.0,
            );
            let attributes = online_only_placeholder_attributes(
                item.is_dir,
                raw_attributes,
                FILE_ATTRIBUTE_DIRECTORY.0,
                FILE_ATTRIBUTE_OFFLINE.0,
            );
            let basic_info = FILE_BASIC_INFO {
                CreationTime: windows_file_time(item.creation_time),
                LastAccessTime: windows_file_time(item.last_write_time),
                LastWriteTime: windows_file_time(item.last_write_time),
                FileAttributes: attributes,
                ..Default::default()
            };
            entries.push(PlaceholderEntry {
                name: wide(&item.name),
                identity: canonical_identity(&rel).into_bytes(),
                metadata: CF_FS_METADATA {
                    BasicInfo: basic_info,
                    FileSize: size,
                },
            });
        }

        let total = entries.len();
        let chunks: Vec<&[PlaceholderEntry]> = entries.chunks(FETCH_PLACEHOLDER_BATCH).collect();
        for (idx, chunk) in chunks.iter().enumerate() {
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            let is_last = idx + 1 == chunks.len();
            transfer_placeholder_batch(info, total, chunk, full_listing && is_last, NTSTATUS(0));
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn validate_data(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() || (*info).CallbackContext.is_null() {
            return;
        }
        let info = &*info;
        let params = &*params;
        let validate = params.Anonymous.ValidateData;
        if validate.Flags.0 & CF_CALLBACK_VALIDATE_DATA_FLAG_EXPLICIT_HYDRATION.0 == 0 {
            return;
        }

        let Some(remote_path) = read_file_identity(info) else {
            return;
        };

        // Read directly from CallbackContext (kept alive until CfDisconnectSyncRoot returns)
        // so validate_data never contends with disconnect/remove on `registered()`.
        let runtime = &*(info.CallbackContext.cast::<CallbackConfig>());
        let base_url = runtime.base_url.clone();
        let token = runtime.token.clone();

        let remote_size = probe_remote_size(&base_url, &token, &remote_path);
        let local_size = info.FileSize.max(0) as u64;
        let changed = matches!(remote_size, Some(size) if size != local_size);

        let mut operation = ack_info(
            info,
            if changed {
                CF_OPERATION_TYPE_RESTART_HYDRATION
            } else {
                CF_OPERATION_TYPE_ACK_DATA
            },
        );

        if changed {
            let metadata = CF_FS_METADATA {
                BasicInfo: FILE_BASIC_INFO {
                    FileAttributes: FILE_ATTRIBUTE_NORMAL.0,
                    ..Default::default()
                },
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
            return;
        }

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
    });
}

#[cfg(windows)]
fn probe_remote_size(base_url: &str, token: &str, remote_path: &str) -> Option<u64> {
    let authority = base_url.strip_prefix("http://")?;
    let (host_port, _) = authority.split_once('/').unwrap_or((authority, ""));
    let (host, port) = host_port.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    let address = (host.trim_matches(['[', ']']), port)
        .to_socket_addrs()
        .ok()?
        .next()?;
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(10))).ok()?;
    let uri = encode_path(remote_path);
    write!(
        stream,
        "GET {uri} HTTP/1.1\r\nHost: {host_port}\r\nAuthorization: Bearer {token}\r\nRange: bytes=0-0\r\nConnection: close\r\n\r\n"
    )
    .ok()?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).ok()?;
    let split = response.windows(4).position(|w| w == b"\r\n\r\n")?;
    let headers = std::str::from_utf8(&response[..split]).ok()?;
    for line in headers.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("content-range:") {
            let total = rest.rsplit('/').next()?.trim();
            return total.parse::<u64>().ok();
        }
    }
    None
}

#[cfg(windows)]
unsafe extern "system" fn cancel_fetch_data(
    info: *const CF_CALLBACK_INFO,
    _params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() {
            return;
        }
        let info = &*info;
        if let Ok(map) = active_fetches().lock() {
            if let Some(flag) = map.get(&info.RequestKey) {
                flag.store(true, Ordering::Release);
            }
        }
    });
}

#[cfg(windows)]
unsafe extern "system" fn fetch_data(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) {
    let _ = std::panic::catch_unwind(|| unsafe {
        if info.is_null() || params.is_null() {
            return;
        }
        let Some(job) = build_fetch_job(info, params) else {
            complete_fetch_fallback(&*info);
            return;
        };
        if enqueue_fetch_job(job).is_err() {
            complete_fetch_fallback(&*info);
        }
    });
}

#[cfg(windows)]
unsafe fn build_fetch_job(
    info: *const CF_CALLBACK_INFO,
    params: *const CF_CALLBACK_PARAMETERS,
) -> Option<FetchJob> {
    let info = unsafe { &*info };
    if info.CallbackContext.is_null() {
        return None;
    }
    let params = unsafe { &*params };
    let fetch = unsafe { params.Anonymous.FetchData };
    let path = unsafe { read_file_identity(info) };
    let runtime = unsafe { &*(info.CallbackContext.cast::<CallbackConfig>()) };
    let cancelled = {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut map) = active_fetches().lock() {
            map.insert(info.RequestKey, flag.clone());
        }
        flag
    };
    Some(FetchJob {
        path,
        range: aligned_transfer_range(fetch.RequiredFileOffset, fetch.RequiredLength, info.FileSize).ok(),
        file_size: info.FileSize,
        connection_key: info.ConnectionKey,
        transfer_key: info.TransferKey,
        correlation_vector: unsafe { copy_correlation_vector(info.CorrelationVector) },
        request_key: info.RequestKey,
        base_url: runtime.base_url.clone(),
        token: runtime.token.clone(),
        cancelled,
    })
}

#[cfg(windows)]
fn dispatch_disk_allocation_stats(cmd: &Value) -> Result<Value, String> {
    let registered_root = registered()
        .lock()
        .map_err(|_| "registration lock poisoned")?
        .as_ref()
        .map(|root| root._config.root.clone());

    if let Some(root) = registered_root {
        let requested = cmd.get("path").and_then(Value::as_str).unwrap_or("");
        let root_str = root.to_string_lossy().replace('/', "\\");
        let req_str = requested.replace('/', "\\");
        if !requested.is_empty() && req_str.eq_ignore_ascii_case(root_str.trim_end_matches('\\')) {
            return get_disk_allocation_stats(&root, &json!({}));
        }
        return get_disk_allocation_stats(&root, cmd);
    }

    let path_str = field_string(cmd, "path")?;
    let target = PathBuf::from(path_str);
    get_disk_allocation_stats(&target, &json!({}))
}

#[cfg(windows)]
fn build_sync_status_buffer(message: &str, code: u32) -> Vec<u8> {
    let header_size = std::mem::size_of::<CF_SYNC_STATUS>();
    let utf16: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
    let desc_bytes = utf16.len() * 2;
    let status = CF_SYNC_STATUS {
        StructSize: header_size as u32,
        Code: code,
        DescriptionOffset: header_size as u32,
        DescriptionLength: desc_bytes as u32,
        ..Default::default()
    };
    let mut buf = vec![0u8; header_size + desc_bytes];
    unsafe {
        std::ptr::write_unaligned(buf.as_mut_ptr().cast::<CF_SYNC_STATUS>(), status);
    }
    for (idx, unit) in utf16.iter().enumerate() {
        let pos = header_size + idx * 2;
        buf[pos..pos + 2].copy_from_slice(&unit.to_le_bytes());
    }
    buf
}

#[cfg(windows)]
fn report_sync_status(cmd: &Value) -> Result<Value, String> {
    let message = cmd.get("message").and_then(Value::as_str).unwrap_or("");
    let code = cmd.get("code").and_then(Value::as_u64).unwrap_or(0) as u32;
    let sync_root_path = {
        let current = registered().lock().map_err(|_| "registration lock poisoned")?;
        let root = current.as_ref().ok_or("SyncRoot is not registered")?;
        if root.connection.is_none() {
            return Err("SyncRoot connection is not active".into());
        }
        root._config.root.clone()
    };
    let root_wide = wide(&sync_root_path.to_string_lossy());

    if message.is_empty() && code == 0 {
        unsafe {
            CfReportSyncStatus(PCWSTR::from_raw(root_wide.as_ptr()), None)
                .map_err(|error| format!("CfReportSyncStatus clear: {error}"))?;
        }
        return Ok(json!({ "reported": true, "code": 0, "message": "" }));
    }

    let buf = build_sync_status_buffer(message, code);
    unsafe {
        CfReportSyncStatus(
            PCWSTR::from_raw(root_wide.as_ptr()),
            Some(buf.as_ptr().cast::<CF_SYNC_STATUS>()),
        )
        .map_err(|error| format!("CfReportSyncStatus: {error}"))?;
    }
    Ok(json!({ "reported": true, "code": code, "message": message }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sync_root_registration_rolls_back_cfapi_when_winrt_registration_fails() {
        use std::cell::Cell;
        let cfapi_rollback = Cell::new(false);
        let result = complete_sync_root_registration::<()>(
            || Err("WinRT unavailable".into()),
            || panic!("CfConnectSyncRoot must not run after WinRT failure"),
            || Ok(()),
            || {
                cfapi_rollback.set(true);
                Ok(())
            },
        );
        assert!(result.unwrap_err().contains("CfAPI registration rolled back"));
        assert!(cfapi_rollback.get());
    }

    #[test]
    fn sync_root_registration_rolls_back_both_layers_when_connect_fails() {
        use std::cell::RefCell;
        let rollbacks = RefCell::new(Vec::new());
        let result = complete_sync_root_registration(
            || Ok(()),
            || Err::<(), _>("connect unavailable".into()),
            || {
                rollbacks.borrow_mut().push("winrt");
                Ok(())
            },
            || {
                rollbacks.borrow_mut().push("cfapi");
                Ok(())
            },
        );
        assert!(result.unwrap_err().contains("CfConnectSyncRoot failed"));
        assert_eq!(*rollbacks.borrow(), vec!["winrt", "cfapi"]);
    }

    #[test]
    fn registration_guard_treats_empty_provider_as_ours() {
        // (provider, identity) -> owned_by_other. Empty provider = truncated
        // CfGetSyncRootInfoByPath read seen in production ("provider ()"),
        // never a foreign owner.
        let other = b"OtherProviderSyncRoot";
        let ours = SYNC_ROOT_IDENTITY;
        assert!(!registration_owned_by_other("", other));
        assert!(!registration_owned_by_other("", ours));
        assert!(!registration_owned_by_other("", b""));
        assert!(!registration_owned_by_other("TeleVault", other));
        assert!(!registration_owned_by_other("TeleVaultSyncRoot", other));
        assert!(!registration_owned_by_other("Other", ours));
        assert!(registration_owned_by_other("Other", other));
        assert!(registration_owned_by_other("OneDrive", other));
    }

    #[test]
    fn readonly_probe_policy_rejects_registration_and_mutating_placeholder_commands() {
        assert!(read_only_action_allowed("setReadOnlyRoot"));
        assert!(read_only_action_allowed("getPlaceholderInfo"));
        assert!(read_only_action_allowed("querySyncRootRegistration"));
        for action in [
            "registerSyncRoot", "disconnectSyncRoot", "createPlaceholder", "hydratePlaceholder",
            "dehydratePlaceholder", "setInSyncState", "setPinState", "deletePlaceholder", "renamePlaceholder",
        ] {
            assert!(!read_only_action_allowed(action), "read-only mode must reject {action}");
        }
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
    fn parses_rpc_fetch_placeholders_items_and_filters_by_pattern() {
        let reply = json!({
            "ok": true,
            "items": [
                {
                    "name": "photo.JPG",
                    "isDir": false,
                    "size": 12345,
                    "creationTime": 132_000_000_000_000_000_u64,
                    "lastWriteTime": 132_500_000_000_000_000_u64,
                    "attributes": 0x20
                },
                {
                    "name": "notes.txt",
                    "isDir": false,
                    "size": 50
                },
                {
                    "name": "Subdir",
                    "isDir": true,
                    "size": 999
                }
            ]
        });

        let jpgs = parse_rpc_placeholder_items(&reply, "*.jpg").unwrap();
        assert_eq!(jpgs.len(), 1);
        assert_eq!(jpgs[0].name, "photo.JPG");
        assert_eq!(jpgs[0].size, 12345);
        assert_eq!(jpgs[0].last_write_time, 132_500_000_000_000_000);

        let all = parse_rpc_placeholder_items(&reply, "*").unwrap();
        assert_eq!(all.len(), 3);
        assert!(all[2].is_dir);

        let host_reply = json!({
            "rpcReply": 91,
            "ok": true,
            "entries": [
                {
                    "name": "contrato.pdf",
                    "isDir": false,
                    "size": 2048,
                    "mtimeMs": 1_700_000_005_000_u64,
                    "creationTimeMs": 1_700_000_000_000_u64
                }
            ]
        });
        let host_items = parse_rpc_placeholder_items(&host_reply, "*.pdf").unwrap();
        assert_eq!(host_items.len(), 1);
        assert_eq!(host_items[0].last_write_time, 133_444_736_050_000_000);
    }

    #[cfg(windows)]
    #[test]
    fn disconnect_releases_lock_before_cf_disconnect_and_restores_on_error() {
        let slot = Mutex::new(Some(RegisteredRoot {
            connection: Some(CF_CONNECTION_KEY(77)),
            _config: Box::new(CallbackConfig {
                root: PathBuf::from(r"C:\TeleVault"),
                base_url: "http://127.0.0.1:1".into(),
                token: "tok".into(),
            }),
        }));

        // On disconnect failure, the lock must be unlocked during callback drain and restored afterwards.
        let err = disconnect_root_with(&slot, None, |key| {
            assert_eq!(key.0, 77);
            assert!(
                slot.try_lock().is_ok(),
                "registered mutex must NOT be held during CfDisconnectSyncRoot"
            );
            Err("simulated disconnect failure".into())
        })
        .unwrap_err();
        assert!(err.contains("simulated disconnect failure"));
        assert!(slot.lock().unwrap().is_some());

        // On success, the lock is unlocked during disconnect and cleared afterwards.
        disconnect_root_with(&slot, Some(Path::new(r"C:\TeleVault")), |key| {
            assert_eq!(key.0, 77);
            assert!(slot.try_lock().is_ok());
            Ok(())
        })
        .unwrap();
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn derives_new_relative_path_and_identity_for_rename_completion() {
        let root = Path::new(r"C:\Users\testuser\TeleVault");
        assert_eq!(
            relative_path_from_callback(root, "C:", r"\Users\testuser\TeleVault\Docs\Novo Nome.txt"),
            Some("Docs/Novo Nome.txt".to_string())
        );
        assert_eq!(
            relative_path_from_callback(root, "", r"c:\users\testuser\televault\Foto.jpg"),
            Some("Foto.jpg".to_string())
        );
        assert_eq!(
            relative_path_from_callback(root, "C:", r"\Other\Outside.txt"),
            None
        );
    }

    #[cfg(windows)]
    #[test]
    fn builds_cf_sync_status_buffer_with_utf16_description() {
        let buf = build_sync_status_buffer("Sincronizando 3 arquivos", 42);
        let header_size = std::mem::size_of::<CF_SYNC_STATUS>();
        assert!(buf.len() > header_size);
        let status = unsafe { std::ptr::read_unaligned(buf.as_ptr().cast::<CF_SYNC_STATUS>()) };
        assert_eq!(status.StructSize as usize, header_size);
        assert_eq!(status.Code, 42);
        assert_eq!(status.DescriptionOffset as usize, header_size);
        let expected_utf16: Vec<u16> = "Sincronizando 3 arquivos\0".encode_utf16().collect();
        assert_eq!(status.DescriptionLength as usize, expected_utf16.len() * 2);
    }

    #[test]
    fn fetch_backoff_cools_down_failed_dir_and_clears_on_success_or_expiry() {
        let backoff = FetchBackoff::default();
        let cooldown = Duration::from_millis(5000);
        let t0 = std::time::Instant::now();

        assert!(!backoff.is_in_backoff("Docs", t0, cooldown));
        backoff.record_failure("Docs", t0, cooldown);

        assert!(backoff.is_in_backoff("docs", t0 + Duration::from_millis(1000), cooldown));
        assert!(!backoff.is_in_backoff("Other", t0 + Duration::from_millis(1000), cooldown));
        assert!(!backoff.is_in_backoff("Docs", t0 + Duration::from_millis(5000), cooldown));

        backoff.record_failure("Docs", t0, cooldown);
        assert!(backoff.is_in_backoff("Docs", t0 + Duration::from_millis(100), cooldown));
        backoff.record_success("DOCS");
        assert!(!backoff.is_in_backoff("Docs", t0 + Duration::from_millis(100), cooldown));
    }

    #[test]
    fn fetch_backoff_prunes_expired_and_caps_entries() {
        let backoff = FetchBackoff::default();
        let cooldown = Duration::from_millis(5000);
        let t0 = std::time::Instant::now();

        backoff.record_failure("ExpiredDir", t0, cooldown);
        backoff.record_failure("FreshDir", t0 + Duration::from_millis(6000), cooldown);
        {
            let map = backoff.failures.lock().unwrap();
            assert!(!map.contains_key("expireddir"));
            assert!(map.contains_key("freshdir"));
        }

        let t1 = t0 + Duration::from_millis(7000);
        for i in 0..=MAX_FETCH_BACKOFF_ENTRIES {
            backoff.record_failure(
                &format!("dir-{i}"),
                t1 + Duration::from_millis(i as u64),
                cooldown,
            );
        }
        let map = backoff.failures.lock().unwrap();
        assert_eq!(map.len(), MAX_FETCH_BACKOFF_ENTRIES);
        assert!(!map.contains_key("dir-0"));
        assert!(map.contains_key(&format!("dir-{MAX_FETCH_BACKOFF_ENTRIES}")));
    }

    #[test]
    fn directory_snapshot_serves_root_nested_case_insensitive_and_pattern() {
        let cache = DirectorySnapshotCache::default();
        assert!(!cache.has_snapshot());
        assert_eq!(cache.lookup("", "*"), None);

        let reply = cache
            .apply_update(&json!({
                "revision": 10,
                "replace": true,
                "directories": {
                    "": [
                        { "name": "Docs", "isDir": true, "size": 0, "mtimeMs": 1_700_000_000_000_u64 },
                        { "name": "readme.txt", "isDir": false, "size": 12, "mtimeMs": 1_700_000_000_000_u64 }
                    ],
                    "Docs/2026": [
                        { "name": "photo.JPG", "isDir": false, "size": 2048, "mtimeMs": 1_700_000_005_000_u64 },
                        { "name": "report.pdf", "isDir": false, "size": 4096, "mtimeMs": 1_700_000_006_000_u64 }
                    ]
                }
            }))
            .unwrap();
        assert_eq!(reply["accepted"], true);
        assert!(cache.has_snapshot());

        let root_all = cache.lookup("", "*").unwrap();
        assert_eq!(root_all.len(), 2);
        assert!(root_all[0].is_dir);

        let nested_jpg = cache.lookup("docs/2026", "*.jpg").unwrap();
        assert_eq!(nested_jpg.len(), 1);
        assert_eq!(nested_jpg[0].name, "photo.JPG");
        assert_eq!(nested_jpg[0].size, 2048);

        let nested_all = cache.lookup("DOCS/2026", "").unwrap();
        assert_eq!(nested_all.len(), 2);

        // Missing folder inside a populated snapshot returns empty vec (no RPC fallback).
        assert_eq!(cache.lookup("NonExistent", "*"), Some(Vec::new()));
    }

    #[test]
    fn directory_snapshot_rejects_stale_revision_supports_incremental_and_clear() {
        let cache = DirectorySnapshotCache::default();
        cache
            .apply_update(&json!({
                "revision": 10,
                "replace": true,
                "directories": {
                    "": [{ "name": "a.txt", "isDir": false, "size": 1 }],
                    "Docs": [{ "name": "old.pdf", "isDir": false, "size": 2 }]
                }
            }))
            .unwrap();

        let stale = cache
            .apply_update(&json!({
                "revision": 9,
                "replace": true,
                "directories": {
                    "": [{ "name": "stale.txt", "isDir": false, "size": 99 }]
                }
            }))
            .unwrap();
        assert_eq!(stale["accepted"], false);
        assert_eq!(stale["stale"], true);
        assert_eq!(cache.lookup("", "*").unwrap()[0].name, "a.txt");

        let inc = cache
            .apply_update(&json!({
                "revision": 11,
                "replace": false,
                "dir": "Docs",
                "entries": [{ "name": "new.pdf", "isDir": false, "size": 3 }]
            }))
            .unwrap();
        assert_eq!(inc["accepted"], true);
        assert_eq!(cache.lookup("", "*").unwrap()[0].name, "a.txt");
        assert_eq!(cache.lookup("docs", "*").unwrap()[0].name, "new.pdf");

        cache.apply_update(&json!({ "clear": true })).unwrap();
        assert!(!cache.has_snapshot());
        assert_eq!(cache.lookup("", "*"), None);
    }

    #[test]
    fn directory_snapshot_rejects_unsafe_paths_and_names() {
        let cache = DirectorySnapshotCache::default();
        assert!(cache
            .apply_update(&json!({
                "revision": 1,
                "directories": { "../escape": [] }
            }))
            .is_err());
        assert!(cache
            .apply_update(&json!({
                "revision": 1,
                "directories": { "C:/Windows": [] }
            }))
            .is_err());
        assert!(cache
            .apply_update(&json!({
                "revision": 1,
                "directories": { "": [{ "name": "sub/file.txt", "isDir": false, "size": 1 }] }
            }))
            .is_err());
        assert!(!cache.has_snapshot());
    }
}
