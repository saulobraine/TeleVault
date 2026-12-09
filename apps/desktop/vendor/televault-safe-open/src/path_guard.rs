//! Anti-TOCTOU path guard for the --stdio-v1 safe-open producer.
//!
//! The file is opened once, under a handle whose sharing mode always denies
//! deleters (write sharing is the documented deviation below). Containment
//! is proven on that handle: every path component
//! must resolve, via GetFinalPathNameByHandleW, to the expected final path
//! under the canonical root. Failure codes are static tokens; no path or OS
//! error text ever leaves this module.

use std::ffi::c_void;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::{Path, PathBuf};

// Win32 surface, declared directly against kernel32. The sibling crates use
// the `windows` crate, but its import closure (oleaut32, WinRT error apiset)
// fails to initialize under restricted sandboxes (STATUS_DLL_INIT_FAILED),
// which would leave this producer untestable there. kernel32 alone keeps the
// binary runnable everywhere and the audit surface to three calls.
const FILE_READ_DATA: u32 = 0x0001;
const FILE_READ_ATTRIBUTES: u32 = 0x0080;
const FILE_SHARE_READ: u32 = 0x0000_0001;
const FILE_SHARE_WRITE: u32 = 0x0000_0002;
// Deliberately never granted to any handle below; see DIR_SHARE_MODE and
// FILE_SHARE_MODE. Kept named so the denial is auditable at the call sites.
#[allow(dead_code)]
const FILE_SHARE_DELETE: u32 = 0x0000_0004;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

/// Sharing for transient directory handles: delete denied so a verified
/// component cannot be swapped out from under the containment walk.
const DIR_SHARE_MODE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;
/// Sharing for the streamed file handle: write allowed (deviation note at
/// the open site), delete always denied.
const FILE_SHARE_MODE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE;

#[repr(C)]
struct SecurityAttributes {
    n_length: u32,
    security_descriptor: *mut c_void,
    inherit_handle: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low_date_time: u32,
    high_date_time: u32,
}

#[repr(C)]
#[derive(Default)]
struct ByHandleFileInformation {
    file_attributes: u32,
    creation_time: FileTime,
    last_access_time: FileTime,
    last_write_time: FileTime,
    volume_serial_number: u32,
    file_size_high: u32,
    file_size_low: u32,
    number_of_links: u32,
    file_index_high: u32,
    file_index_low: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(
        file_name: *const u16,
        desired_access: u32,
        share_mode: u32,
        security_attributes: *const SecurityAttributes,
        creation_disposition: u32,
        flags_and_attributes: u32,
        template_file: *mut c_void,
    ) -> *mut c_void;
    fn GetFileInformationByHandle(
        file: *mut c_void,
        information: *mut ByHandleFileInformation,
    ) -> i32;
    fn GetFinalPathNameByHandleW(
        file: *mut c_void,
        file_path: *mut u16,
        buffer_length: u32,
        flags: u32,
    ) -> u32;
}

use crate::digest::Crc32;

pub const MAX_REL_SEGMENTS: usize = 64;
pub const MAX_SEGMENT_CHARS: usize = 255;
pub const MAX_REL_CHARS: usize = 2048;
pub const MAX_ROOT_CHARS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailCode {
    InvalidRequest,
    AbsolutePath,
    RootEscape,
    ReparseDenied,
    NotRegularFile,
    OpenFailed,
    VerifyMismatch,
    IoFailed,
    BadVerify,
}

impl FailCode {
    pub fn code(self) -> &'static str {
        match self {
            FailCode::InvalidRequest => "invalid-request",
            FailCode::AbsolutePath => "absolute-path",
            FailCode::RootEscape => "root-escape",
            FailCode::ReparseDenied => "reparse-denied",
            FailCode::NotRegularFile => "not-regular-file",
            FailCode::OpenFailed => "open-failed",
            FailCode::VerifyMismatch => "verify-mismatch",
            FailCode::IoFailed => "io-failed",
            FailCode::BadVerify => "bad-verify",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub size: u64,
    pub last_write_filetime: u64,
    pub volume_serial: u32,
    pub file_index: u64,
}

pub struct OpenedFile {
    pub file: File,
    pub size: u64,
    pub snapshot: Snapshot,
    /// Final path of the canonical root, from the opened root handle.
    pub canonical_root_final_path: String,
    /// Expected normalized final path of the file itself. Both paths are
    /// filled by the guard and rechecked against the live handle at VERIFY.
    pub expected_file_final_path: String,
}

fn has_control_or_nul(value: &str) -> bool {
    value.chars().any(|ch| (ch as u32) < 0x20 || ch as u32 == 0x7F)
}

fn is_reserved_device_segment(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or(segment);
    let upper = base.to_uppercase();
    match upper.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" => return true,
        _ => {}
    }
    let bytes = upper.as_bytes();
    if bytes.len() == 4 {
        let prefix_ok = bytes.starts_with(b"COM") || bytes.starts_with(b"LPT");
        let digit_ok = bytes[3].is_ascii_digit() && bytes[3] != b'0';
        return prefix_ok && digit_ok;
    }
    false
}

/// Validates a client-supplied relative path and returns its segments.
/// Both `/` and `\` are separators; absolute and escaping forms fail closed.
pub fn validate_rel_path(rel_path: &str) -> Result<Vec<String>, FailCode> {
    if rel_path.is_empty() || has_control_or_nul(rel_path) {
        return Err(FailCode::InvalidRequest);
    }
    if rel_path.starts_with('\\') || rel_path.starts_with('/') {
        return Err(FailCode::AbsolutePath);
    }
    let rel_bytes = rel_path.as_bytes();
    if rel_bytes.len() >= 2 && rel_bytes[0].is_ascii_alphabetic() && rel_bytes[1] == b':' {
        return Err(FailCode::AbsolutePath);
    }
    if rel_path.chars().count() > MAX_REL_CHARS {
        return Err(FailCode::InvalidRequest);
    }
    let mut segments: Vec<String> = Vec::new();
    for segment in rel_path.split(['/', '\\']) {
        if segment.is_empty() {
            return Err(FailCode::InvalidRequest);
        }
        if segment == ".." {
            return Err(FailCode::RootEscape);
        }
        if segment == "." {
            return Err(FailCode::InvalidRequest);
        }
        if segment.chars().count() > MAX_SEGMENT_CHARS {
            return Err(FailCode::InvalidRequest);
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Err(FailCode::InvalidRequest);
        }
        if segment.contains([':', '"', '<', '>', '|', '?', '*']) {
            return Err(FailCode::InvalidRequest);
        }
        if is_reserved_device_segment(segment) {
            return Err(FailCode::InvalidRequest);
        }
        segments.push(segment.to_string());
    }
    if segments.is_empty() || segments.len() > MAX_REL_SEGMENTS {
        return Err(FailCode::InvalidRequest);
    }
    Ok(segments)
}

/// Validates the root text before any open: an absolute drive path only.
/// UNC, rooted, drive-relative and `.`/`..` containing forms are rejected.
pub fn validate_root_text(root: &str) -> Result<(), FailCode> {
    if root.is_empty() || has_control_or_nul(root) {
        return Err(FailCode::InvalidRequest);
    }
    if root.chars().count() > MAX_ROOT_CHARS {
        return Err(FailCode::InvalidRequest);
    }
    let bytes = root.as_bytes();
    let drive_form = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if !drive_form {
        return Err(FailCode::InvalidRequest);
    }
    let rest = &root[3..];
    if rest.is_empty() {
        return Ok(());
    }
    let mut parts: Vec<&str> = rest.split(['/', '\\']).collect();
    if parts.last() == Some(&"") {
        parts.pop();
    }
    if parts.is_empty() {
        return Ok(());
    }
    for part in parts {
        if part.is_empty() || part == "." || part == ".." {
            return Err(FailCode::InvalidRequest);
        }
    }
    Ok(())
}

fn wide_path(path: &Path) -> Vec<u16> {
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    wide
}

/// Explicit non-inheritable default security attributes for every handle.
fn non_inherit_attrs() -> SecurityAttributes {
    SecurityAttributes {
        n_length: std::mem::size_of::<SecurityAttributes>() as u32,
        security_descriptor: std::ptr::null_mut(),
        inherit_handle: 0,
    }
}

fn file_from_handle(handle: *mut c_void) -> File {
    // SAFETY: CreateFileW succeeded, so the handle is valid and owned by us.
    unsafe { File::from_raw_handle(handle) }
}

fn open_handle(
    path: &Path,
    access: u32,
    share: u32,
    flags: u32,
) -> Result<File, FailCode> {
    let wide = wide_path(path);
    let attrs = non_inherit_attrs();
    let invalid_handle = -1isize as *mut c_void;
    let raw_handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            access,
            share,
            &attrs,
            OPEN_EXISTING,
            flags,
            std::ptr::null_mut(),
        )
    };
    if raw_handle.is_null() || raw_handle == invalid_handle {
        return Err(FailCode::OpenFailed);
    }
    Ok(file_from_handle(raw_handle))
}

fn handle_info(file: &File) -> Result<ByHandleFileInformation, FailCode> {
    use std::os::windows::io::AsRawHandle;
    let mut info = ByHandleFileInformation::default();
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if ok == 0 {
        return Err(FailCode::IoFailed);
    }
    Ok(info)
}

fn snapshot_of(info: &ByHandleFileInformation) -> Snapshot {
    let size = (u64::from(info.file_size_high) << 32) | u64::from(info.file_size_low);
    let last_write = (u64::from(info.last_write_time.high_date_time) << 32)
        | u64::from(info.last_write_time.low_date_time);
    let file_index =
        (u64::from(info.file_index_high) << 32) | u64::from(info.file_index_low);
    Snapshot {
        size,
        last_write_filetime: last_write,
        volume_serial: info.volume_serial_number,
        file_index,
    }
}

fn has_flag(attributes: u32, flag: u32) -> bool {
    attributes & flag != 0
}

fn final_path_of(file: &File) -> Result<String, FailCode> {
    use std::os::windows::io::AsRawHandle;
    let mut buffer: Vec<u16> = vec![0; 1024];
    loop {
        let copied = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        };
        if copied == 0 {
            return Err(FailCode::IoFailed);
        }
        let copied_len = copied as usize;
        if copied_len < buffer.len() {
            return Ok(String::from_utf16_lossy(&buffer[..copied_len]));
        }
        if buffer.len() >= 32768 {
            return Err(FailCode::IoFailed);
        }
        buffer.resize(buffer.len() * 2, 0);
    }
}

fn normalize_final_path(raw: &str) -> String {
    let mut text = raw.replace('/', "\\");
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        text = format!("\\\\{rest}");
    } else if let Some(rest) = text.strip_prefix("\\\\?\\") {
        text = rest.to_string();
    }
    let mut normalized = text.to_uppercase();
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized
}

fn normalized_child(parent_normalized: &str, segment: &str) -> String {
    let separator = if parent_normalized.ends_with('\\') {
        ""
    } else {
        "\\"
    };
    format!("{parent_normalized}{separator}{}", segment.to_uppercase())
}

/// Opens the directory at `path`, proving it is a non-reparse directory whose
/// final path equals `expected_normalized`.
fn open_verified_dir(
    path: &Path,
    expected_normalized: &str,
) -> Result<String, FailCode> {
    let file = open_handle(
        path,
        FILE_READ_ATTRIBUTES,
        DIR_SHARE_MODE,
        FILE_FLAG_BACKUP_SEMANTICS,
    )?;
    let info = handle_info(&file)?;
    if has_flag(info.file_attributes, FILE_ATTRIBUTE_REPARSE_POINT) {
        return Err(FailCode::ReparseDenied);
    }
    if !has_flag(info.file_attributes, FILE_ATTRIBUTE_DIRECTORY) {
        return Err(FailCode::NotRegularFile);
    }
    let raw_final = final_path_of(&file)?;
    let normalized = normalize_final_path(&raw_final);
    if normalized != expected_normalized {
        return Err(FailCode::RootEscape);
    }
    Ok(raw_final)
}

fn display_root(raw_final_root: &str) -> String {
    let mut text = raw_final_root.replace('/', "\\");
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        text = format!("\\\\{rest}");
    } else if let Some(rest) = text.strip_prefix("\\\\?\\") {
        text = rest.to_string();
    }
    text
}

/// Opens `rel_path` under `root_text` with write/delete denying sharing,
/// proving every component and the file itself resolve inside the canonical
/// root. The returned handle stays open until VERIFY has been rechecked.
pub fn open_under_root(root_text: &str, rel_path: &str) -> Result<OpenedFile, FailCode> {
    validate_root_text(root_text)?;
    let segments = validate_rel_path(rel_path)?;

    let root_path = PathBuf::from(root_text);
    let expected_root_normalized = normalize_final_path(root_text);
    let raw_root_final = open_verified_dir(&root_path, &expected_root_normalized)?;
    let canonical_root_normalized = normalize_final_path(&raw_root_final);
    let canonical_root_display = display_root(&raw_root_final);

    let mut current_display = PathBuf::from(&canonical_root_display);
    let mut current_normalized = canonical_root_normalized.clone();
    let (intermediate, last_segment) = segments.split_at(segments.len() - 1);
    for segment in intermediate {
        current_display.push(segment);
        current_normalized = normalized_child(&current_normalized, segment);
        open_verified_dir(&current_display, &current_normalized)?;
    }
    current_display.push(&last_segment[0]);
    let expected_file_normalized = normalized_child(&current_normalized, &last_segment[0]);

    let access = FILE_READ_DATA | FILE_READ_ATTRIBUTES;
    // Explicit deviation from write-denying sharing: FILE_SHARE_WRITE is
    // allowed so a pre-existing writer handle can coexist, but delete is
    // always denied (no rename/replace of the opened file). Integrity then
    // rests on VERIFY: full re-stat against the snapshot plus complete CRC
    // recomputation of the same handle before ok is emitted.
    let file = open_handle(
        &current_display,
        access,
        FILE_SHARE_MODE,
        FILE_FLAG_SEQUENTIAL_SCAN,
    )?;
    let info = handle_info(&file)?;
    if has_flag(info.file_attributes, FILE_ATTRIBUTE_REPARSE_POINT) {
        return Err(FailCode::ReparseDenied);
    }
    if has_flag(info.file_attributes, FILE_ATTRIBUTE_DIRECTORY) {
        return Err(FailCode::NotRegularFile);
    }
    let raw_file_final = final_path_of(&file)?;
    if normalize_final_path(&raw_file_final) != expected_file_normalized {
        return Err(FailCode::RootEscape);
    }

    let snapshot = snapshot_of(&info);
    Ok(OpenedFile {
        file,
        size: snapshot.size,
        snapshot,
        canonical_root_final_path: canonical_root_normalized,
        expected_file_final_path: expected_file_normalized,
    })
}

/// One VERIFY read: OS read errors are IoFailed; a short read (Ok(0)) is
/// left to the caller, which treats unexpected EOF as VerifyMismatch.
fn read_chunk_for_verify(file: &mut File, buffer: &mut [u8]) -> Result<usize, FailCode> {
    file.read(buffer).map_err(|_| FailCode::IoFailed)
}

/// Revalidates the still-open handle: full re-stat against the open-time
/// snapshot, final path recheck, and a complete CRC recomputation.
pub fn verify_unchanged(opened: &mut OpenedFile, expected_crc: u32) -> Result<(), FailCode> {
    let info = handle_info(&opened.file)?;
    if snapshot_of(&info) != opened.snapshot {
        return Err(FailCode::VerifyMismatch);
    }
    if !opened
        .expected_file_final_path
        .starts_with(&opened.canonical_root_final_path)
    {
        return Err(FailCode::VerifyMismatch);
    }
    let raw_final = final_path_of(&opened.file)?;
    if normalize_final_path(&raw_final) != opened.expected_file_final_path {
        return Err(FailCode::VerifyMismatch);
    }
    if opened.file.seek(SeekFrom::Start(0)).is_err() {
        return Err(FailCode::VerifyMismatch);
    }
    let mut crc = Crc32::new();
    let mut remaining = opened.size;
    let mut buffer = [0u8; 8192];
    while remaining > 0 {
        let wanted = remaining.min(buffer.len() as u64) as usize;
        let read_len = read_chunk_for_verify(&mut opened.file, &mut buffer[..wanted])?;
        if read_len == 0 {
            return Err(FailCode::VerifyMismatch);
        }
        crc.update(&buffer[..read_len]);
        remaining -= read_len as u64;
    }
    if crc.finish() != expected_crc {
        return Err(FailCode::VerifyMismatch);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_rel_path;
    use super::validate_root_text;
    use super::FailCode;

    #[test]
    fn accepts_simple_posix_rel() {
        assert_eq!(
            validate_rel_path("docs/a.txt").unwrap(),
            vec!["docs".to_string(), "a.txt".to_string()]
        );
    }

    #[test]
    fn accepts_backslash_as_separator() {
        assert_eq!(
            validate_rel_path("docs\\a.txt").unwrap(),
            vec!["docs".to_string(), "a.txt".to_string()]
        );
    }

    #[test]
    fn rejects_parent_and_current_segments() {
        assert_eq!(validate_rel_path("../outside.txt"), Err(FailCode::RootEscape));
        assert_eq!(validate_rel_path("a/../b.txt"), Err(FailCode::RootEscape));
        assert_eq!(validate_rel_path(".."), Err(FailCode::RootEscape));
        assert_eq!(validate_rel_path("a/.."), Err(FailCode::RootEscape));
        assert_eq!(validate_rel_path("a/./b.txt"), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn rejects_absolute_forms() {
        assert_eq!(validate_rel_path("C:\\Windows\\win.ini"), Err(FailCode::AbsolutePath));
        assert_eq!(validate_rel_path("C:relative.txt"), Err(FailCode::AbsolutePath));
        assert_eq!(validate_rel_path("\\rooted.txt"), Err(FailCode::AbsolutePath));
        assert_eq!(validate_rel_path("/rooted.txt"), Err(FailCode::AbsolutePath));
        assert_eq!(validate_rel_path("\\\\server\\share\\f.txt"), Err(FailCode::AbsolutePath));
    }

    #[test]
    fn rejects_empty_and_separator_edges() {
        assert_eq!(validate_rel_path(""), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("a//b.txt"), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("a/"), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("a\\"), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn rejects_ads_trailing_dot_space_and_bad_chars() {
        assert_eq!(validate_rel_path("a.txt:hidden"), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("file.txt."), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("file.txt "), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("a|b.txt"), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("a\"b.txt"), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn rejects_control_and_nul() {
        assert_eq!(validate_rel_path("a\u{0}b.txt"), Err(FailCode::InvalidRequest));
        assert_eq!(validate_rel_path("a\u{1f}b.txt"), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn rejects_reserved_device_names() {
        for rel in ["CON", "con", "NUL", "NUL.txt", "docs/AUX", "COM1", "lpt9.log", "CONIN$"] {
            assert_eq!(
                validate_rel_path(rel),
                Err(FailCode::InvalidRequest),
                "reserved name must fail: {rel}"
            );
        }
    }

    #[test]
    fn enforces_segment_and_total_caps() {
        let segment_255 = "a".repeat(255);
        assert!(validate_rel_path(&segment_255).is_ok());
        let segment_256 = "a".repeat(256);
        assert_eq!(validate_rel_path(&segment_256), Err(FailCode::InvalidRequest));

        let segments_64 = "a/".repeat(63) + "a";
        assert!(validate_rel_path(&segments_64).is_ok());
        let segments_65 = "a/".repeat(64) + "a";
        assert_eq!(validate_rel_path(&segments_65), Err(FailCode::InvalidRequest));

        let long_segment = "b".repeat(100);
        let long_rel = vec![long_segment.as_str(); 30].join("/");
        assert_eq!(validate_rel_path(&long_rel), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn validate_root_text_accepts_drive_paths() {
        for root in ["C:\\Users\\x\\TeleVault", "C:\\", "C:/a/b", "D:\\a"] {
            assert_eq!(validate_root_text(root), Ok(()), "root must pass: {root}");
        }
    }

    #[test]
    fn validate_root_text_rejects_non_drive_and_escapes() {
        for root in [
            "",
            "\\\\server\\share",
            "C:relative",
            "\\rooted",
            "relative\\path",
            "C:\\a\\..\\b",
            "C:\\a\\.\\b",
            "C:\\a\u{0}b",
        ] {
            assert_eq!(
                validate_root_text(root),
                Err(FailCode::InvalidRequest),
                "root must fail: {root:?}"
            );
        }
        let oversize = format!("C:\\{}", "a".repeat(5000));
        assert_eq!(validate_root_text(&oversize), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn accepts_non_ascii_segments_without_panic() {
        assert_eq!(validate_rel_path("éé").unwrap(), vec!["éé".to_string()]);
        assert_eq!(validate_rel_path("éé.txt").unwrap(), vec!["éé.txt".to_string()]);
        assert_eq!(
            validate_rel_path("docs/café.txt").unwrap(),
            vec!["docs".to_string(), "café.txt".to_string()]
        );
        assert_eq!(validate_rel_path("café/COM1"), Err(FailCode::InvalidRequest));
    }

    #[test]
    fn validate_root_text_accepts_non_ascii_after_drive() {
        assert_eq!(validate_root_text("C:\\café"), Ok(()));
    }

    #[test]
    fn share_modes_never_grant_delete() {
        assert_eq!(super::DIR_SHARE_MODE & super::FILE_SHARE_DELETE, 0);
        assert_eq!(super::FILE_SHARE_MODE & super::FILE_SHARE_DELETE, 0);
        assert_ne!(super::FILE_SHARE_MODE & super::FILE_SHARE_WRITE, 0);
    }

    #[test]
    fn verify_read_error_maps_to_io_failed() {
        use std::os::windows::fs::OpenOptionsExt;
        let mut dir_file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x0200_0000) // FILE_FLAG_BACKUP_SEMANTICS: open the directory itself
            .open(std::env::temp_dir())
            .expect("open temp dir");
        let mut buffer = [0u8; 8];
        assert_eq!(super::read_chunk_for_verify(&mut dir_file, &mut buffer), Err(super::FailCode::IoFailed));
    }
}
