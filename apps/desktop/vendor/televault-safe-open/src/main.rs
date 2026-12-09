//! --stdio-v1 safe-open producer (see safe-open-helper-client.ts for the wire
//! contract). Reads one JSON request line {root, relPath} on stdin, opens the
//! file under root without following reparse points, streams a v1 header plus
//! exactly size binary bytes on stdout, then answers VERIFY on stderr only
//! after revalidating the still-open handle. stdout carries no logs, ever.

mod digest;
mod path_guard;

use std::ffi::OsStr;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::ExitCode;

use digest::Crc32;
use path_guard::{open_under_root, verify_unchanged, FailCode};

const MAX_REQUEST_LINE: usize = 65_536;
const MAX_VERIFY_LINE: usize = 1_024;
const CHUNK_BYTES: usize = 8_192;

fn write_stderr_token(line: &str) {
    let mut stderr = io::stderr().lock();
    let _ = stderr.write_all(line.as_bytes());
    let _ = stderr.flush();
}

fn fail(code: FailCode) -> ExitCode {
    write_stderr_token(&format!("TELEVAULT-VERIFY fail:{}\n", code.code()));
    ExitCode::from(1)
}

/// Reads one newline-terminated line with a hard cap. Oversize input fails
/// closed instead of growing without bound.
fn read_bounded_line(
    reader: &mut impl BufRead,
    cap: usize,
) -> Result<Vec<u8>, FailCode> {
    let mut line: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf().map_err(|_| FailCode::IoFailed)?;
        if available.is_empty() {
            return Ok(line);
        }
        if let Some(newline_at) = available.iter().position(|byte| *byte == b'\n') {
            line.extend_from_slice(&available[..=newline_at]);
            reader.consume(newline_at + 1);
            if line.len() > cap {
                return Err(FailCode::InvalidRequest);
            }
            return Ok(line);
        }
        line.extend_from_slice(available);
        let consumed = available.len();
        reader.consume(consumed);
        if line.len() > cap {
            return Err(FailCode::InvalidRequest);
        }
    }
}

fn strip_line_end(line: &[u8]) -> &[u8] {
    let without_lf = match line.last() {
        Some(b'\n') => &line[..line.len() - 1],
        _ => line,
    };
    match without_lf.last() {
        Some(b'\r') => &without_lf[..without_lf.len() - 1],
        _ => without_lf,
    }
}

fn parse_request(line: &[u8]) -> Result<(String, String), FailCode> {
    let value: serde_json::Value =
        serde_json::from_slice(line).map_err(|_| FailCode::InvalidRequest)?;
    let object = value.as_object().ok_or(FailCode::InvalidRequest)?;
    if object.len() != 2 {
        return Err(FailCode::InvalidRequest);
    }
    let root = object
        .get("root")
        .and_then(serde_json::Value::as_str)
        .ok_or(FailCode::InvalidRequest)?;
    let rel_path = object
        .get("relPath")
        .and_then(serde_json::Value::as_str)
        .ok_or(FailCode::InvalidRequest)?;
    Ok((root.to_string(), rel_path.to_string()))
}

fn main() -> ExitCode {
    let mut args = std::env::args_os();
    let _program = args.next();
    let mode = args.next();
    let has_extra = args.next().is_some();
    if mode.as_deref() != Some(OsStr::new("--stdio-v1")) || has_extra {
        write_stderr_token("TELEVAULT-VERIFY fail:invalid-request\n");
        return ExitCode::from(2);
    }
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => fail(code),
    }
}

fn run() -> Result<(), FailCode> {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());

    let request_raw = read_bounded_line(&mut reader, MAX_REQUEST_LINE)?;
    let request_line = strip_line_end(&request_raw);
    if request_line.is_empty() {
        return Err(FailCode::InvalidRequest);
    }
    let (root, rel_path) = parse_request(request_line)?;
    let mut opened = open_under_root(&root, &rel_path)?;

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let header = format!(
        "{{\"v\":1,\"size\":{},\"id\":\"{:x}-{:x}\"}}\n",
        opened.size,
        std::process::id(),
        opened.size
    );
    out.write_all(header.as_bytes())
        .map_err(|_| FailCode::IoFailed)?;
    out.flush().map_err(|_| FailCode::IoFailed)?;

    let mut crc = Crc32::new();
    let mut remaining = opened.size;
    let mut buffer = [0u8; CHUNK_BYTES];
    while remaining > 0 {
        let wanted = remaining.min(buffer.len() as u64) as usize;
        let read_len = opened
            .file
            .read(&mut buffer[..wanted])
            .map_err(|_| FailCode::IoFailed)?;
        if read_len == 0 {
            return Err(FailCode::IoFailed);
        }
        crc.update(&buffer[..read_len]);
        out.write_all(&buffer[..read_len])
            .map_err(|_| FailCode::IoFailed)?;
        remaining -= read_len as u64;
    }
    out.flush().map_err(|_| FailCode::IoFailed)?;
    drop(out);

    let verify_raw = read_bounded_line(&mut reader, MAX_VERIFY_LINE)?;
    if strip_line_end(&verify_raw) != b"VERIFY" {
        return Err(FailCode::BadVerify);
    }

    verify_unchanged(&mut opened, crc.finish())?;
    write_stderr_token("TELEVAULT-VERIFY ok\n");
    Ok(())
}
