//! Named Pipe NDJSON client for TeleVault Shell Extension.

use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::{CloseHandle, GENERIC_READ, GENERIC_WRITE, HANDLE};
#[cfg(windows)]
use windows::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_EXISTING,
};
#[cfg(windows)]
use windows::Win32::System::Pipes::{
    SetNamedPipeHandleState, WaitNamedPipeW, PIPE_READMODE_BYTE,
};

const PIPE_TIMEOUT_MS: u32 = 120;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
static NEXT_REQ_ID: AtomicU64 = AtomicU64::new(1);

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Computes lowercase SHA-256 hex digest of `input`.
pub fn sha256_hex(input: &[u8]) -> String {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = input.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (idx, word) in block.chunks_exact(4).enumerate() {
            w[idx] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for idx in 16..64 {
            let s0 = w[idx - 15].rotate_right(7) ^ w[idx - 15].rotate_right(18) ^ (w[idx - 15] >> 3);
            let s1 = w[idx - 2].rotate_right(17) ^ w[idx - 2].rotate_right(19) ^ (w[idx - 2] >> 10);
            w[idx] = w[idx - 16]
                .wrapping_add(s0)
                .wrapping_add(w[idx - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for idx in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[idx])
                .wrapping_add(w[idx]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        let deltas = [a, b, c, d, e, f, g, h];
        for (slot, delta) in state.iter_mut().zip(deltas) {
            *slot = slot.wrapping_add(delta);
        }
    }

    let mut hex = String::with_capacity(64);
    for word in state {
        hex.push_str(&format!("{word:08x}"));
    }
    hex
}

/// Derives `\\.\pipe\TeleVaultShellExt-<sha256_16_username_lower>`.
pub fn derive_pipe_name(username: &str) -> String {
    let normalized = username.trim().to_lowercase();
    let digest = sha256_hex(normalized.as_bytes());
    format!(r"\\.\pipe\TeleVaultShellExt-{}", &digest[..16])
}

/// Returns the Named Pipe path for the current Windows user.
pub fn current_pipe_name() -> String {
    let username = std::env::var("USERNAME").unwrap_or_else(|_| "default".into());
    derive_pipe_name(&username)
}

/// Formats one NDJSON request line for the ShellSocketServer.
pub fn encode_ndjson_request(id: &str, op: &str, payload: Value) -> String {
    let mut map = match payload {
        Value::Object(obj) => obj,
        _ => serde_json::Map::new(),
    };
    map.insert("id".into(), Value::String(id.into()));
    map.insert("op".into(), Value::String(op.into()));
    format!("{}\n", Value::Object(map))
}

/// Returns `true` for excluded system/temp files such as `desktop.ini` or `~$*`.
pub fn should_skip_overlay_path(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return true;
    }
    let name = Path::new(trimmed)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(trimmed)
        .to_lowercase();

    if name == "desktop.ini" || name == "thumbs.db" || name.starts_with("~$") {
        return true;
    }
    if name.starts_with(".sync_") && name.contains(".db") {
        return true;
    }
    name.ends_with(".tmp") || name.ends_with(".part") || name.ends_with(".crdownload")
}

fn decode_base64_char(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Decodes standard Base64 into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.len() % 4 != 0 {
        return Err("invalid base64 length".into());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let a = decode_base64_char(chunk[0]).ok_or("invalid base64 character")?;
        let b = decode_base64_char(chunk[1]).ok_or("invalid base64 character")?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if pad2 && !pad3 {
            return Err("invalid base64 padding".into());
        }
        let c = if pad2 {
            0
        } else {
            decode_base64_char(chunk[2]).ok_or("invalid base64 character")?
        };
        let d = if pad3 {
            0
        } else {
            decode_base64_char(chunk[3]).ok_or("invalid base64 character")?
        };
        out.push((a << 2) | (b >> 4));
        if !pad2 {
            out.push((b << 4) | (c >> 2));
        }
        if !pad3 {
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

/// Sync state returned by `ShellSocketServer` `getState`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellItemState {
    pub status: String,
    pub in_sync: bool,
    pub message: String,
}

/// Decoded thumbnail payload returned by `ShellSocketServer` `getThumbnail`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThumbnailPayload {
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[cfg(windows)]
struct OwnedPipeHandle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedPipeHandle {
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
fn send_pipe_request(op: &str, payload: Value) -> Option<Value> {
    let pipe_name = current_pipe_name();
    let wide_pipe = wide(&pipe_name);
    let ready = unsafe { WaitNamedPipeW(PCWSTR::from_raw(wide_pipe.as_ptr()), PIPE_TIMEOUT_MS) };
    if !ready.as_bool() {
        return None;
    }

    let handle = unsafe {
        CreateFileW(
            PCWSTR::from_raw(wide_pipe.as_ptr()),
            GENERIC_READ.0 | GENERIC_WRITE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    }
    .ok()?;
    let guard = OwnedPipeHandle(handle);

    let mode = PIPE_READMODE_BYTE;
    unsafe {
        let _ = SetNamedPipeHandleState(guard.0, Some(&mode), None, None);
    }

    let req_id = format!("sx-{}", NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed));
    let line = encode_ndjson_request(&req_id, op, payload);
    let mut written = 0u32;
    unsafe {
        WriteFile(guard.0, Some(line.as_bytes()), Some(&mut written), None).ok()?;
    }

    let mut response = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    loop {
        let mut read_bytes = 0u32;
        let ok = unsafe { ReadFile(guard.0, Some(&mut chunk), Some(&mut read_bytes), None) }.is_ok();
        if !ok || read_bytes == 0 {
            break;
        }
        response.extend_from_slice(&chunk[..read_bytes as usize]);
        if response.contains(&b'\n') || response.len() >= MAX_RESPONSE_BYTES {
            break;
        }
    }

    let first_line = response.split(|&b| b == b'\n').next()?;
    let parsed: Value = serde_json::from_slice(first_line).ok()?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    Some(parsed)
}

/// Queries `getState` over the Named Pipe with a short non-blocking timeout.
#[cfg(windows)]
pub fn query_item_state(path: &str) -> Option<ShellItemState> {
    if should_skip_overlay_path(path) {
        return None;
    }
    let reply = send_pipe_request("getState", json!({ "path": path }))?;
    Some(ShellItemState {
        status: reply
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        in_sync: reply.get("inSync").and_then(Value::as_bool).unwrap_or(false),
        message: reply
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

/// Queries `getThumbnail` over the Named Pipe without hydrating the local file.
#[cfg(windows)]
pub fn query_thumbnail(path: &str, size: u32) -> Option<ThumbnailPayload> {
    let reply = send_pipe_request("getThumbnail", json!({ "path": path, "size": size }))?;
    let data_b64 = reply.get("dataBase64").and_then(Value::as_str)?;
    let bytes = decode_base64(data_b64).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(ThumbnailPayload {
        mime: reply
            .get("mime")
            .and_then(Value::as_str)
            .unwrap_or("image/png")
            .to_string(),
        bytes,
    })
}

/// Sends `invokeCommand` (`pin` | `unpin` | `sync` | `open`) over the Named Pipe.
#[cfg(windows)]
pub fn invoke_shell_command(command: &str, path: &str) -> bool {
    send_pipe_request(
        "invokeCommand",
        json!({ "command": command, "path": path }),
    )
    .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_deterministic_pipe_name_from_lowercase_username() {
        let a = derive_pipe_name("Baggute");
        let b = derive_pipe_name("  baggute  ");
        assert_eq!(a, b);
        assert!(a.starts_with(r"\\.\pipe\TeleVaultShellExt-"));
        let suffix = a.strip_prefix(r"\\.\pipe\TeleVaultShellExt-").unwrap();
        assert_eq!(suffix.len(), 16);
        assert!(suffix.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn encodes_single_line_ndjson_requests() {
        let line = encode_ndjson_request("req-1", "getState", json!({ "path": r"C:\TeleVault\a.txt" }));
        assert!(line.ends_with('\n'));
        let parsed: Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(parsed["id"], "req-1");
        assert_eq!(parsed["op"], "getState");
        assert_eq!(parsed["path"], r"C:\TeleVault\a.txt");
    }

    #[test]
    fn filters_desktop_ini_and_temp_files_from_overlays() {
        assert!(should_skip_overlay_path(r"C:\TeleVault\desktop.ini"));
        assert!(should_skip_overlay_path(r"C:\TeleVault\Desktop.INI"));
        assert!(should_skip_overlay_path(r"C:\TeleVault\~$report.docx"));
        assert!(should_skip_overlay_path(r"C:\TeleVault\file.tmp"));
        assert!(should_skip_overlay_path(r"C:\TeleVault\.sync_journal.db-wal"));
        assert!(!should_skip_overlay_path(r"C:\TeleVault\report.pdf"));
    }

    #[test]
    fn decodes_base64_payloads() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("SGVsbG8h").unwrap(), b"Hello!");
        assert!(decode_base64("invalid!").is_err());
    }
}
