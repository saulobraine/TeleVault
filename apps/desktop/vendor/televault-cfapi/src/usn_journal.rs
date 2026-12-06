//! NTFS USN Journal query and change reader for Boot Discovery.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, ERROR_HANDLE_EOF, HANDLE};
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FileIdType, GetFinalPathNameByHandleW, GetVolumePathNameW, OpenFileById,
    FILE_ATTRIBUTE_DIRECTORY, FILE_FLAG_BACKUP_SEMANTICS, FILE_GENERIC_READ, FILE_ID_DESCRIPTOR,
    FILE_ID_DESCRIPTOR_0, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING, SYNCHRONIZE, VOLUME_NAME_DOS,
};
#[cfg(windows)]
use windows::Win32::System::Ioctl::{
    FSCTL_QUERY_USN_JOURNAL, FSCTL_READ_USN_JOURNAL, READ_USN_JOURNAL_DATA_V0,
    USN_JOURNAL_DATA_V0, USN_RECORD_V2,
};
#[cfg(windows)]
use windows::Win32::System::IO::DeviceIoControl;

const USN_RECORD_V2_MIN_SIZE: usize = 60;
const ERROR_JOURNAL_ENTRY_DELETED: i32 = 1181;
const ERROR_JOURNAL_ENTRY_DELETED_HRESULT: i32 = 0x8007_049Du32 as i32;

/// Pure representation of a parsed `USN_RECORD_V2` entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawUsnRecord {
    pub file_reference_number: u64,
    pub parent_file_reference_number: u64,
    pub usn: i64,
    pub reason: u32,
    pub file_attributes: u32,
    pub file_name: String,
}

/// Returns `true` when the journal was recreated or wrapped past `start_usn`.
pub fn is_journal_wrapped(
    expected_journal_id: u64,
    start_usn: i64,
    current_journal_id: u64,
    lowest_valid_usn: i64,
) -> bool {
    expected_journal_id != current_journal_id || start_usn < lowest_valid_usn
}

fn read_u16_le(slice: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([slice[offset], slice[offset + 1]])
}

fn read_u32_le(slice: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        slice[offset],
        slice[offset + 1],
        slice[offset + 2],
        slice[offset + 3],
    ])
}

fn read_u64_le(slice: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes([
        slice[offset],
        slice[offset + 1],
        slice[offset + 2],
        slice[offset + 3],
        slice[offset + 4],
        slice[offset + 5],
        slice[offset + 6],
        slice[offset + 7],
    ])
}

fn read_i64_le(slice: &[u8], offset: usize) -> i64 {
    i64::from_le_bytes([
        slice[offset],
        slice[offset + 1],
        slice[offset + 2],
        slice[offset + 3],
        slice[offset + 4],
        slice[offset + 5],
        slice[offset + 6],
        slice[offset + 7],
    ])
}

fn decode_utf16_name(record_slice: &[u8], name_offset: usize, name_len: usize) -> Result<String, String> {
    let end = name_offset
        .checked_add(name_len)
        .ok_or_else(|| "USN record filename offset overflow".to_string())?;
    if end > record_slice.len() || name_len % 2 != 0 {
        return Err("USN record filename bounds invalid".into());
    }
    let units: Vec<u16> = record_slice[name_offset..end]
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    Ok(String::from_utf16_lossy(&units))
}

fn parse_single_usn_record(slice: &[u8]) -> Result<(usize, Option<RawUsnRecord>), String> {
    if slice.len() < 8 {
        return Err("truncated USN record header".into());
    }
    let record_len = read_u32_le(slice, 0) as usize;
    if record_len < 8 || record_len > slice.len() {
        return Err("invalid USN record length".into());
    }
    let major_version = read_u16_le(slice, 4);
    if major_version != 2 {
        return Ok((record_len, None));
    }
    if record_len < USN_RECORD_V2_MIN_SIZE {
        return Err("USN_RECORD_V2 shorter than minimum header".into());
    }
    let record_slice = &slice[..record_len];
    let name_len = read_u16_le(record_slice, 56) as usize;
    let name_offset = read_u16_le(record_slice, 58) as usize;
    if name_offset < USN_RECORD_V2_MIN_SIZE {
        return Err("USN_RECORD_V2 name_offset inside header".into());
    }
    let file_name = decode_utf16_name(record_slice, name_offset, name_len)?;
    let record = RawUsnRecord {
        file_reference_number: read_u64_le(record_slice, 8),
        parent_file_reference_number: read_u64_le(record_slice, 16),
        usn: read_i64_le(record_slice, 24),
        reason: read_u32_le(record_slice, 40),
        file_attributes: read_u32_le(record_slice, 52),
        file_name,
    };
    Ok((record_len, Some(record)))
}

/// Parses an `FSCTL_READ_USN_JOURNAL` output buffer into `(next_usn, records)`.
pub fn parse_usn_buffer(buf: &[u8]) -> Result<(i64, Vec<RawUsnRecord>), String> {
    if buf.len() < 8 {
        return Err("USN buffer shorter than 8-byte nextUsn header".into());
    }
    let next_usn = read_i64_le(buf, 0);
    let mut records = Vec::new();
    let mut offset = 8usize;
    while offset < buf.len() {
        let (consumed, parsed) = parse_single_usn_record(&buf[offset..])?;
        if let Some(record) = parsed {
            records.push(record);
        }
        offset += consumed;
    }
    Ok((next_usn, records))
}

#[cfg(windows)]
struct OwnedVolumeHandle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedVolumeHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn strip_extended_prefix(path: &str) -> String {
    path.strip_prefix(r"\\?\")
        .unwrap_or(path)
        .trim_end_matches(['\\', '/'])
        .to_string()
}

#[cfg(windows)]
fn volume_device_path_for(target_path: &Path) -> Result<String, String> {
    let target_wide = wide(&target_path.to_string_lossy());
    let mut volume_buf = vec![0u16; 260];
    unsafe {
        GetVolumePathNameW(PCWSTR::from_raw(target_wide.as_ptr()), &mut volume_buf)
            .map_err(|error| format!("GetVolumePathNameW {}: {error}", target_path.display()))?;
    }
    let nul_pos = volume_buf
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(volume_buf.len());
    let mount_point = String::from_utf16_lossy(&volume_buf[..nul_pos]);
    let trimmed = mount_point.trim_end_matches('\\');
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        return Ok(format!(r"\\.\{trimmed}"));
    }
    Ok(trimmed.to_string())
}

#[cfg(windows)]
fn open_volume_handle(volume_device: &str, access: u32) -> Result<OwnedVolumeHandle, String> {
    let wide_device = wide(volume_device);
    let share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    let handle = unsafe {
        CreateFileW(
            PCWSTR::from_raw(wide_device.as_ptr()),
            access,
            share,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
    }
    .map_err(|error| format!("open volume {volume_device}: {error}"))?;
    Ok(OwnedVolumeHandle(handle))
}

#[cfg(windows)]
fn query_journal_data(volume_handle: HANDLE) -> Result<USN_JOURNAL_DATA_V0, String> {
    let mut data = USN_JOURNAL_DATA_V0::default();
    let mut bytes_returned = 0u32;
    unsafe {
        DeviceIoControl(
            volume_handle,
            FSCTL_QUERY_USN_JOURNAL,
            None,
            0,
            Some((&mut data as *mut USN_JOURNAL_DATA_V0).cast()),
            std::mem::size_of::<USN_JOURNAL_DATA_V0>() as u32,
            Some(&mut bytes_returned),
            None,
        )
        .map_err(|error| format!("FSCTL_QUERY_USN_JOURNAL: {error}"))?;
    }
    Ok(data)
}

#[cfg(windows)]
fn parse_u64_field(cmd: &Value, key: &str) -> Result<u64, String> {
    let value = cmd
        .get(key)
        .ok_or_else(|| format!("missing field: {key}"))?;
    if let Some(num) = value.as_u64() {
        return Ok(num);
    }
    if let Some(text) = value.as_str() {
        return text
            .parse::<u64>()
            .map_err(|_| format!("invalid u64 field {key}: {text}"));
    }
    Err(format!("invalid u64 field: {key}"))
}

#[cfg(windows)]
fn parse_i64_field(cmd: &Value, key: &str) -> Result<i64, String> {
    let value = cmd
        .get(key)
        .ok_or_else(|| format!("missing field: {key}"))?;
    if let Some(num) = value.as_i64() {
        return Ok(num);
    }
    if let Some(text) = value.as_str() {
        return text
            .parse::<i64>()
            .map_err(|_| format!("invalid i64 field {key}: {text}"));
    }
    Err(format!("invalid i64 field: {key}"))
}

#[cfg(windows)]
fn resolve_sync_root_arg(cmd: &Value, fallback_root: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(path_str) = cmd.get("path").and_then(Value::as_str) {
        if !path_str.trim().is_empty() {
            return Ok(PathBuf::from(path_str));
        }
    }
    fallback_root
        .map(Path::to_path_buf)
        .ok_or_else(|| "missing string field: path".to_string())
}

#[cfg(windows)]
fn resolve_parent_dir_path(
    volume_handle: HANDLE,
    parent_file_ref: u64,
    cache: &mut HashMap<u64, Option<PathBuf>>,
) -> Option<PathBuf> {
    if let Some(cached) = cache.get(&parent_file_ref) {
        return cached.clone();
    }
    let descriptor = FILE_ID_DESCRIPTOR {
        dwSize: std::mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
        Type: FileIdType,
        Anonymous: FILE_ID_DESCRIPTOR_0 {
            FileId: parent_file_ref as i64,
        },
    };
    let share = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    let opened = unsafe {
        OpenFileById(
            volume_handle,
            &descriptor,
            FILE_READ_ATTRIBUTES.0,
            share,
            None,
            FILE_FLAG_BACKUP_SEMANTICS,
        )
    };
    let resolved = match opened {
        Ok(file_handle) => {
            let _guard = OwnedVolumeHandle(file_handle);
            let mut buf = vec![0u16; 1024];
            let len = unsafe { GetFinalPathNameByHandleW(file_handle, &mut buf, VOLUME_NAME_DOS) };
            if len == 0 || len as usize >= buf.len() {
                None
            } else {
                let raw = String::from_utf16_lossy(&buf[..len as usize]);
                Some(PathBuf::from(strip_extended_prefix(&raw)))
            }
        }
        Err(_) => None,
    };
    cache.insert(parent_file_ref, resolved.clone());
    resolved
}

#[cfg(windows)]
fn normalize_root_path(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    strip_extended_prefix(&resolved.to_string_lossy().replace('/', "\\"))
}

#[cfg(windows)]
fn component_eq_ignore_case(left: Component<'_>, right: Component<'_>) -> bool {
    left.as_os_str().to_string_lossy().to_lowercase()
        == right.as_os_str().to_string_lossy().to_lowercase()
}

#[cfg(windows)]
fn relative_path_under_root(root_canonical: &str, candidate: &Path) -> Option<String> {
    let root_norm = strip_extended_prefix(&root_canonical.replace('/', "\\"));
    let cand_norm = strip_extended_prefix(&candidate.to_string_lossy().replace('/', "\\"));
    let root_components: Vec<Component<'_>> = Path::new(&root_norm).components().collect();
    let cand_components: Vec<Component<'_>> = Path::new(&cand_norm).components().collect();

    if cand_components.len() <= root_components.len() {
        return None;
    }
    for (root_comp, cand_comp) in root_components.iter().zip(cand_components.iter()) {
        if !component_eq_ignore_case(*root_comp, *cand_comp) {
            return None;
        }
    }

    let mut rel_parts = Vec::with_capacity(cand_components.len() - root_components.len());
    for comp in &cand_components[root_components.len()..] {
        match comp {
            Component::Normal(part) => rel_parts.push(part.to_string_lossy().into_owned()),
            _ => return None,
        }
    }
    Some(rel_parts.join("/"))
}

/// Queries the NTFS USN journal state for the volume hosting `cmd["path"]`.
#[cfg(windows)]
pub fn query_usn_journal(cmd: &Value, fallback_root: Option<&Path>) -> Result<Value, String> {
    let target_path = resolve_sync_root_arg(cmd, fallback_root)?;
    let volume_device = volume_device_path_for(&target_path)?;
    let handle = open_volume_handle(&volume_device, FILE_READ_ATTRIBUTES.0 | SYNCHRONIZE.0)?;
    let data = query_journal_data(handle.0)?;
    Ok(json!({
        "journalId": data.UsnJournalID.to_string(),
        "nextUsn": data.NextUsn,
        "lowestValidUsn": data.LowestValidUsn,
    }))
}

#[cfg(windows)]
fn read_usn_chunk(
    volume_handle: HANDLE,
    read_data: &READ_USN_JOURNAL_DATA_V0,
    buf: &mut [u8],
) -> Result<usize, windows::core::Error> {
    let mut bytes_returned = 0u32;
    unsafe {
        DeviceIoControl(
            volume_handle,
            FSCTL_READ_USN_JOURNAL,
            Some((read_data as *const READ_USN_JOURNAL_DATA_V0).cast()),
            std::mem::size_of::<READ_USN_JOURNAL_DATA_V0>() as u32,
            Some(buf.as_mut_ptr().cast()),
            buf.len() as u32,
            Some(&mut bytes_returned),
            None,
        )?;
    }
    Ok(bytes_returned as usize)
}

#[cfg(windows)]
fn is_journal_deleted_error(error: &windows::core::Error) -> bool {
    let code = error.code().0;
    code == ERROR_JOURNAL_ENTRY_DELETED || code == ERROR_JOURNAL_ENTRY_DELETED_HRESULT
}

/// Reads NTFS USN journal changes filtered to the `cmd["path"]` subtree.
#[cfg(windows)]
pub fn read_usn_changes(cmd: &Value, fallback_root: Option<&Path>) -> Result<Value, String> {
    let _record_v2_size_check = std::mem::size_of::<USN_RECORD_V2>();
    let target_path = resolve_sync_root_arg(cmd, fallback_root)?;
    let expected_journal_id = parse_u64_field(cmd, "journalId")?;
    let mut start_usn = parse_i64_field(cmd, "startUsn")?;

    let volume_device = volume_device_path_for(&target_path)?;
    let volume_handle = open_volume_handle(&volume_device, FILE_GENERIC_READ.0)?;
    let journal = query_journal_data(volume_handle.0)?;

    if is_journal_wrapped(
        expected_journal_id,
        start_usn,
        journal.UsnJournalID,
        journal.LowestValidUsn,
    ) {
        return Ok(json!({
            "nextUsn": journal.NextUsn,
            "wrapped": true,
            "changes": [],
        }));
    }

    let root_canonical = normalize_root_path(&target_path);
    let mut parent_cache: HashMap<u64, Option<PathBuf>> = HashMap::new();
    let mut changes = Vec::new();
    let mut buf = vec![0u8; 64 * 1024];

    loop {
        let read_data = READ_USN_JOURNAL_DATA_V0 {
            StartUsn: start_usn,
            ReasonMask: 0xFFFF_FFFF,
            ReturnOnlyOnClose: 0,
            Timeout: 0,
            BytesToWaitFor: 0,
            UsnJournalID: journal.UsnJournalID,
        };
        let bytes_returned = match read_usn_chunk(volume_handle.0, &read_data, &mut buf) {
            Ok(len) => len,
            Err(error) if error.code() == ERROR_HANDLE_EOF.into() => break,
            Err(error) if is_journal_deleted_error(&error) => {
                return Ok(json!({
                    "nextUsn": journal.NextUsn,
                    "wrapped": true,
                    "changes": [],
                }));
            }
            Err(error) => return Err(format!("FSCTL_READ_USN_JOURNAL: {error}")),
        };
        if bytes_returned <= 8 {
            if bytes_returned == 8 {
                start_usn = read_i64_le(&buf, 0);
            }
            break;
        }
        let (next_usn, records) = parse_usn_buffer(&buf[..bytes_returned])?;
        for record in records {
            let Some(parent_path) = resolve_parent_dir_path(
                volume_handle.0,
                record.parent_file_reference_number,
                &mut parent_cache,
            ) else {
                continue;
            };
            let full_candidate = parent_path.join(&record.file_name);
            let Some(rel_path) = relative_path_under_root(&root_canonical, &full_candidate) else {
                continue;
            };
            let is_dir = (record.file_attributes & FILE_ATTRIBUTE_DIRECTORY.0) != 0;
            changes.push(json!({
                "path": rel_path,
                "fileId": format!("{:016x}", record.file_reference_number),
                "reasonFlags": record.reason,
                "isDir": is_dir,
            }));
        }
        if next_usn <= start_usn {
            start_usn = next_usn;
            break;
        }
        start_usn = next_usn;
    }

    Ok(json!({
        "nextUsn": start_usn,
        "wrapped": false,
        "changes": changes,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_usn_record_v2(
        file_ref: u64,
        parent_ref: u64,
        usn: i64,
        reason: u32,
        attrs: u32,
        name: &str,
    ) -> Vec<u8> {
        let name_utf16: Vec<u16> = name.encode_utf16().collect();
        let name_byte_len = name_utf16.len() * 2;
        let name_offset: u16 = 60;
        let unaligned_len = name_offset as usize + name_byte_len;
        let record_len = (unaligned_len + 7) & !7;
        let mut rec = vec![0u8; record_len];
        rec[0..4].copy_from_slice(&(record_len as u32).to_le_bytes());
        rec[4..6].copy_from_slice(&2u16.to_le_bytes());
        rec[6..8].copy_from_slice(&0u16.to_le_bytes());
        rec[8..16].copy_from_slice(&file_ref.to_le_bytes());
        rec[16..24].copy_from_slice(&parent_ref.to_le_bytes());
        rec[24..32].copy_from_slice(&usn.to_le_bytes());
        rec[40..44].copy_from_slice(&reason.to_le_bytes());
        rec[52..56].copy_from_slice(&attrs.to_le_bytes());
        rec[56..58].copy_from_slice(&(name_byte_len as u16).to_le_bytes());
        rec[58..60].copy_from_slice(&name_offset.to_le_bytes());
        for (i, unit) in name_utf16.iter().enumerate() {
            let pos = name_offset as usize + i * 2;
            rec[pos..pos + 2].copy_from_slice(&unit.to_le_bytes());
        }
        rec
    }

    #[test]
    fn parses_usn_record_v2_buffer_with_multiple_entries() {
        let mut buf = Vec::new();
        let next_usn: i64 = 4096;
        buf.extend_from_slice(&next_usn.to_le_bytes());
        buf.extend_from_slice(&encode_usn_record_v2(
            0x0001_0000_0000_0042,
            0x0001_0000_0000_0010,
            1024,
            0x0000_0100,
            0x20,
            "relatório.pdf",
        ));
        buf.extend_from_slice(&encode_usn_record_v2(
            0x0002_0000_0000_0099,
            0x0001_0000_0000_0010,
            2048,
            0x0000_8000,
            0x10,
            "Pasta",
        ));

        let (parsed_next, records) = parse_usn_buffer(&buf).expect("parse_usn_buffer");
        assert_eq!(parsed_next, 4096);
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].file_reference_number, 0x0001_0000_0000_0042);
        assert_eq!(records[0].parent_file_reference_number, 0x0001_0000_0000_0010);
        assert_eq!(records[0].usn, 1024);
        assert_eq!(records[0].reason, 0x0000_0100);
        assert_eq!(records[0].file_attributes, 0x20);
        assert_eq!(records[0].file_name, "relatório.pdf");
        assert_eq!(records[1].file_name, "Pasta");
        assert_eq!(records[1].file_attributes, 0x10);
    }

    #[test]
    fn detects_wrapped_when_journal_id_changes_or_start_usn_below_lowest() {
        assert!(is_journal_wrapped(100, 500, 101, 0));
        assert!(is_journal_wrapped(100, 499, 100, 500));
        assert!(!is_journal_wrapped(100, 500, 100, 500));
        assert!(!is_journal_wrapped(100, 900, 100, 500));
    }

    #[test]
    fn rejects_usn_record_v2_with_name_offset_inside_header() {
        let mut rec = encode_usn_record_v2(1, 2, 100, 0x100, 0x20, "a.txt");
        // Overwrite NameOffset (bytes 58..60) with 32 (< 60)
        rec[58..60].copy_from_slice(&32u16.to_le_bytes());
        let mut buf = Vec::new();
        buf.extend_from_slice(&1024i64.to_le_bytes());
        buf.extend_from_slice(&rec);
        assert!(parse_usn_buffer(&buf).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn relative_path_under_root_handles_unicode_case_folding_without_panic() {
        // '\u{0130}' (İ, 2 UTF-8 bytes) lowercases to "i\u{0307}" (3 UTF-8 bytes),
        // which would panic or mis-slice on byte-index slicing in both directions.
        let root_upper = "C:/Users/İstan/TeleVault";
        let cand_lower = Path::new(r"\\?\C:\Users\i̇stan\TeleVault\Docs\Relatório.pdf");
        assert_eq!(
            relative_path_under_root(root_upper, cand_lower),
            Some("Docs/Relatório.pdf".to_string())
        );

        let root_lower = r"\\?\C:\Users\i̇stan\TeleVault";
        let cand_upper = Path::new(r"C:\Users\İstan\TeleVault\Docs\Relatório.pdf");
        assert_eq!(
            relative_path_under_root(root_lower, cand_upper),
            Some("Docs/Relatório.pdf".to_string())
        );

        let outside = Path::new(r"C:\Users\Other\TeleVault\Docs\a.txt");
        assert_eq!(relative_path_under_root(root_upper, outside), None);
    }
}
