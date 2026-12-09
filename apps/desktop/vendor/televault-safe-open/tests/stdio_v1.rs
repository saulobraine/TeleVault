//! Integration tests for the --stdio-v1 safe-open producer.
//! All fixtures are synthetic files under a fresh TEMP directory created by
//! each test. No real SyncRoot or profile path is ever opened.

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let unique = format!(
        "televault-safe-open-test-{}-{}-{}",
        tag,
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    );
    let dir = std::env::temp_dir().join(unique);
    fs::create_dir_all(&dir).expect("create temp fixture dir");
    dir
}

fn json_escape(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn request_line(root: &Path, rel_path: &str) -> String {
    format!(
        "{{\"root\":\"{}\",\"relPath\":\"{}\"}}\n",
        json_escape(&root.to_string_lossy()),
        json_escape(rel_path)
    )
}

fn spawn_helper(with_flag: bool) -> Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_televault-safe-open-helper"));
    if with_flag {
        command.arg("--stdio-v1");
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn helper")
}

fn parse_header_size(header_line: &str) -> u64 {
    let marker = "\"size\":";
    let start = header_line
        .find(marker)
        .map(|index| index + marker.len())
        .expect("header carries size");
    let digits: String = header_line[start..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .collect();
    digits.parse().expect("size is numeric")
}

struct FailOutcome {
    stdout: Vec<u8>,
    stderr: String,
    success: bool,
}

fn run_expecting_early_failure(root: &Path, rel_path: &str) -> FailOutcome {
    let mut child = spawn_helper(true);
    {
        let mut stdin = child.stdin.take().expect("child stdin");
        stdin
            .write_all(request_line(root, rel_path).as_bytes())
            .expect("write request");
    }
    let output = child.wait_with_output().expect("collect helper output");
    FailOutcome {
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        success: output.status.success(),
    }
}

fn assert_fail(outcome: &FailOutcome, expected_code: &str) {
    assert!(!outcome.success, "helper must exit nonzero; stderr was: {}", outcome.stderr);
    assert!(
        outcome.stdout.is_empty(),
        "stdout must stay clean on failure, got {} bytes",
        outcome.stdout.len()
    );
    assert!(
        outcome.stderr.contains(&format!("TELEVAULT-VERIFY fail:{expected_code}")),
        "expected fail:{expected_code} on stderr, got: {}",
        outcome.stderr
    );
}

#[test]
fn happy_path_streams_header_body_and_verifies_ok() {
    let root = temp_dir("happy");
    let mut content: Vec<u8> = (0u16..=255).map(|value| value as u8).collect();
    content.extend_from_slice(b"televault-safe-open\n\x00binary-tail");
    fs::create_dir_all(root.join("docs")).expect("create docs dir");
    fs::write(root.join("docs").join("a.bin"), &content).expect("write fixture");

    let mut child = spawn_helper(true);
    let mut stdin = child.stdin.take().expect("child stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("child stdout"));
    let mut stderr = BufReader::new(child.stderr.take().expect("child stderr"));

    stdin
        .write_all(request_line(&root, "docs/a.bin").as_bytes())
        .expect("write request");
    stdin.flush().expect("flush request");

    let mut header_line = String::new();
    stdout.read_line(&mut header_line).expect("read header");
    assert!(header_line.contains("\"v\":1"), "header must carry v1: {header_line}");
    let size = parse_header_size(&header_line);
    assert_eq!(size as usize, content.len());

    let mut body = vec![0u8; content.len()];
    stdout.read_exact(&mut body).expect("read body");
    assert_eq!(body, content, "body bytes must round-trip exactly");

    stdin.write_all(b"VERIFY\n").expect("write VERIFY");
    stdin.flush().expect("flush VERIFY");
    drop(stdin);

    let mut verify_line = String::new();
    stderr.read_line(&mut verify_line).expect("read verify line");
    assert_eq!(verify_line.trim(), "TELEVAULT-VERIFY ok");

    let status = child.wait().expect("wait helper exit");
    assert!(status.success(), "helper must exit 0 after ok, got {status}");

    let mut rest = Vec::new();
    stdout.read_to_end(&mut rest).expect("read stdout tail");
    assert!(rest.is_empty(), "no bytes may follow the body on stdout");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn zero_byte_file_verifies_ok() {
    let root = temp_dir("empty");
    fs::write(root.join("empty.bin"), b"").expect("write empty fixture");

    let mut child = spawn_helper(true);
    let mut stdin = child.stdin.take().expect("child stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("child stdout"));
    let mut stderr = BufReader::new(child.stderr.take().expect("child stderr"));

    stdin
        .write_all(request_line(&root, "empty.bin").as_bytes())
        .expect("write request");
    stdin.flush().expect("flush request");

    let mut header_line = String::new();
    stdout.read_line(&mut header_line).expect("read header");
    assert_eq!(parse_header_size(&header_line), 0);

    stdin.write_all(b"VERIFY\n").expect("write VERIFY");
    stdin.flush().expect("flush VERIFY");
    drop(stdin);

    let mut verify_line = String::new();
    stderr.read_line(&mut verify_line).expect("read verify line");
    assert_eq!(verify_line.trim(), "TELEVAULT-VERIFY ok");

    let status = child.wait().expect("wait helper exit");
    assert!(status.success(), "helper must exit 0 after ok, got {status}");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn rejects_parent_escape_without_any_stdout() {
    let base = temp_dir("escape");
    let root = base.join("root");
    fs::create_dir_all(&root).expect("create root");
    fs::write(base.join("outside.txt"), b"SECRET-OUTSIDE").expect("write outside secret");

    let outcome = run_expecting_early_failure(&root, "../outside.txt");
    assert_fail(&outcome, "root-escape");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn rejects_absolute_relpaths_without_any_stdout() {
    let root = temp_dir("absolute");
    for rel_path in ["C:\\Windows\\win.ini", "/rooted.txt", "\\\\server\\share\\f.txt"] {
        let outcome = run_expecting_early_failure(&root, rel_path);
        assert_fail(&outcome, "absolute-path");
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn rejects_junction_reparse_escape_without_any_stdout() {
    let base = temp_dir("junction");
    let root = base.join("root");
    let outside = base.join("outside");
    fs::create_dir_all(&root).expect("create root");
    fs::create_dir_all(&outside).expect("create outside");
    fs::write(outside.join("secret.txt"), b"SECRET-JUNCTION").expect("write secret");
    let link = root.join("link");
    let status = Command::new("cmd")
        .args(["/C", "mklink", "/J", &link.to_string_lossy(), &outside.to_string_lossy()])
        .status()
        .expect("run mklink");
    assert!(status.success(), "mklink /J must succeed to stage the fixture");

    let outcome = run_expecting_early_failure(&root, "link/secret.txt");
    assert!(!outcome.success, "junction escape must fail");
    assert!(outcome.stdout.is_empty(), "stdout must stay clean, got {} bytes", outcome.stdout.len());
    assert!(
        outcome.stderr.contains("TELEVAULT-VERIFY fail:root-escape")
            || outcome.stderr.contains("TELEVAULT-VERIFY fail:reparse-denied"),
        "expected root-escape or reparse-denied, got: {}",
        outcome.stderr
    );

    let _ = fs::remove_dir(&link);
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn tampered_handle_fails_verify() {
    let root = temp_dir("tamper");
    let target = root.join("data.bin");
    let original = b"0123456789abcdef".repeat(4);
    fs::write(&target, &original).expect("write fixture");
    let mut tamper_handle: File = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&target)
        .expect("pre-open tamper handle");

    let mut child = spawn_helper(true);
    let mut stdin = child.stdin.take().expect("child stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("child stdout"));
    let mut stderr = BufReader::new(child.stderr.take().expect("child stderr"));

    stdin
        .write_all(request_line(&root, "data.bin").as_bytes())
        .expect("write request");
    stdin.flush().expect("flush request");

    let mut header_line = String::new();
    stdout.read_line(&mut header_line).expect("read header");
    let size = parse_header_size(&header_line) as usize;
    let mut body = vec![0u8; size];
    stdout.read_exact(&mut body).expect("read body");
    assert_eq!(body, original, "body must reflect the untampered fixture");

    tamper_handle.seek(SeekFrom::Start(0)).expect("seek tamper handle");
    tamper_handle.write_all(&vec![b'X'; size]).expect("tamper same-length body");
    tamper_handle.flush().expect("flush tamper");

    stdin.write_all(b"VERIFY\n").expect("write VERIFY");
    stdin.flush().expect("flush VERIFY");
    drop(stdin);

    let mut verify_line = String::new();
    stderr.read_line(&mut verify_line).expect("read verify line");
    assert_eq!(verify_line.trim(), "TELEVAULT-VERIFY fail:verify-mismatch");

    let status = child.wait().expect("wait helper exit");
    assert!(!status.success(), "helper must exit nonzero on mismatch, got {status}");

    drop(tamper_handle);
    let _ = fs::remove_dir_all(&root);
}

fn run_with_raw_request(raw_request: &[u8]) -> FailOutcome {
    let mut child = spawn_helper(true);
    {
        let mut stdin = child.stdin.take().expect("child stdin");
        let _ = stdin.write_all(raw_request);
        let _ = stdin.flush();
    }
    let output = child.wait_with_output().expect("collect helper output");
    FailOutcome {
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        success: output.status.success(),
    }
}

#[test]
fn tampered_midstream_fails_verify() {
    let root = temp_dir("tamper-mid");
    let target = root.join("data.bin");
    let original = vec![b'A'; 128 * 1024];
    fs::write(&target, &original).expect("write fixture");
    let mut tamper_handle: File = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&target)
        .expect("pre-open tamper handle");

    let mut child = spawn_helper(true);
    let mut stdin = child.stdin.take().expect("child stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("child stdout"));
    let mut stderr = BufReader::new(child.stderr.take().expect("child stderr"));

    stdin
        .write_all(request_line(&root, "data.bin").as_bytes())
        .expect("write request");
    stdin.flush().expect("flush request");

    let mut header_line = String::new();
    stdout.read_line(&mut header_line).expect("read header");
    let size = parse_header_size(&header_line) as usize;
    let mut first = vec![0u8; 4096];
    stdout.read_exact(&mut first).expect("read first body chunk");

    tamper_handle.seek(SeekFrom::Start(0)).expect("seek tamper handle");
    tamper_handle.write_all(&vec![b'X'; size]).expect("tamper whole body");
    tamper_handle.flush().expect("flush tamper");

    let mut rest = vec![0u8; size - first.len()];
    stdout.read_exact(&mut rest).expect("read remaining body");
    assert!(
        first.iter().all(|byte| *byte == b'A') || rest.iter().any(|byte| *byte == b'X'),
        "fixture must show the stream racing the tamper"
    );

    stdin.write_all(b"VERIFY\n").expect("write VERIFY");
    stdin.flush().expect("flush VERIFY");
    drop(stdin);

    let mut verify_line = String::new();
    stderr.read_line(&mut verify_line).expect("read verify line");
    assert_eq!(verify_line.trim(), "TELEVAULT-VERIFY fail:verify-mismatch");

    let status = child.wait().expect("wait helper exit");
    assert!(!status.success(), "mid-stream tamper must fail verify, got {status}");

    drop(tamper_handle);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn giant_stdin_line_rejected_clean() {
    let root = temp_dir("giant");
    let mut raw = vec![b'a'; 200 * 1024];
    raw.push(b'\n');
    let outcome = run_with_raw_request(&raw);
    assert_fail(&outcome, "invalid-request");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn malformed_requests_rejected_clean() {
    let root = temp_dir("malformed");
    let root_text = root.to_string_lossy().into_owned();
    let cases: Vec<String> = vec![
        "{}\n".to_string(),
        format!("{{\"root\":\"{}\"}}\n", json_escape(&root_text)),
        format!("{{\"root\":1,\"relPath\":\"a.txt\"}}\n"),
        format!(
            "{{\"root\":\"{}\",\"relPath\":\"a.txt\",\"extra\":1}}\n",
            json_escape(&root_text)
        ),
        format!(
            "{{\"root\":\"{}\",\"relPath\":\"a.txt\"}}trailing\n",
            json_escape(&root_text)
        ),
        "not-json\n".to_string(),
    ];
    for raw in cases {
        let outcome = run_with_raw_request(raw.as_bytes());
        assert_fail(&outcome, "invalid-request");
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn reserved_device_names_rejected_clean() {
    let root = temp_dir("reserved");
    for rel_path in ["CON", "docs/NUL.txt", "COM1"] {
        let outcome = run_expecting_early_failure(&root, rel_path);
        assert_fail(&outcome, "invalid-request");
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn broken_stdout_pipe_fails_io_without_panic() {
    let root = temp_dir("broken-pipe");
    let target = root.join("big.bin");
    fs::write(&target, vec![b'B'; 256 * 1024]).expect("write fixture");

    let mut child = spawn_helper(true);
    let mut stdin = child.stdin.take().expect("child stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("child stdout"));
    let mut stderr = BufReader::new(child.stderr.take().expect("child stderr"));

    stdin
        .write_all(request_line(&root, "big.bin").as_bytes())
        .expect("write request");
    stdin.flush().expect("flush request");

    let mut header_line = String::new();
    stdout.read_line(&mut header_line).expect("read header");
    assert!(header_line.contains("\"v\":1"), "header must arrive first: {header_line}");
    drop(stdout);

    let mut fail_line = String::new();
    stderr.read_line(&mut fail_line).expect("read fail line");
    assert_eq!(fail_line.trim(), "TELEVAULT-VERIFY fail:io-failed");

    drop(stdin);
    let status = child.wait().expect("wait helper exit");
    assert_eq!(status.code(), Some(1), "broken pipe must exit 1 without panic");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn wrong_argv_fails_clean_with_exit_2() {
    let mut child = spawn_helper(false);
    let stdin = child.stdin.take().expect("child stdin");
    drop(stdin);
    let output = child.wait_with_output().expect("collect helper output");
    assert!(output.stdout.is_empty(), "stdout must stay clean without the flag");
    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("TELEVAULT-VERIFY fail:invalid-request"),
        "expected invalid-request on stderr, got: {stderr}"
    );
}
