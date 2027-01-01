//! Concurrent hydration worker pool with express/heavy queues and 512 KiB streaming.

#[cfg(windows)]
use crate::callbacks::active_fetches;
#[cfg(windows)]
use crate::ipc::global_rpc;
#[cfg(windows)]
use serde_json::json;
#[cfg(windows)]
use std::io::{Read, Write};
#[cfg(windows)]
use std::net::{TcpStream, ToSocketAddrs};
#[cfg(windows)]
use std::ptr;
use std::sync::atomic::AtomicBool;
#[cfg(windows)]
use std::sync::atomic::Ordering;
#[cfg(windows)]
use std::sync::OnceLock;
use std::sync::{mpsc, Arc, Mutex};
#[cfg(windows)]
use std::time::Duration;
#[cfg(windows)]
use windows::Win32::Foundation::{
    NTSTATUS, STATUS_CLOUD_FILE_ACCESS_DENIED, STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
    STATUS_CLOUD_FILE_REQUEST_CANCELED, STATUS_CLOUD_FILE_UNSUCCESSFUL,
};
#[cfg(windows)]
use windows::Win32::System::CorrelationVector::CORRELATION_VECTOR;
#[cfg(windows)]
use windows::Win32::Storage::CloudFilters::{
    CfExecute, CfReportProviderProgress, CF_CALLBACK_INFO, CF_CONNECTION_KEY,
    CF_OPERATION_INFO, CF_OPERATION_PARAMETERS, CF_OPERATION_PARAMETERS_0,
    CF_OPERATION_PARAMETERS_0_0, CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
    CF_OPERATION_TYPE_TRANSFER_DATA,
};

pub const CF_TRANSFER_ALIGNMENT: u64 = 4096;
pub const STREAM_WINDOW_BYTES: u64 = 512 * 1024;
pub const EXPRESS_QUEUE_MAX_BYTES: u64 = 256 * 1024;
#[cfg(windows)]
pub const DEFAULT_HEAVY_WORKERS: usize = 4;
#[cfg(windows)]
pub const DEFAULT_EXPRESS_WORKERS: usize = 2;

/// Categorized HTTP/transport failure produced while fetching a range from DriveServer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FetchFailureKind {
    Cancelled,
    AccessDenied,
    NetworkUnavailable,
    Unsuccessful,
}

/// Expands a requested Cloud Files range to 4-KiB transfer alignment.
/// The final range may be shorter only when it ends at logical EOF.
pub fn aligned_transfer_range(offset: i64, length: i64, file_size: i64) -> Result<(u64, u64), String> {
    if offset < 0 || length <= 0 || file_size <= 0 {
        return Err("FETCH_DATA range is empty or invalid".into());
    }
    let file_size = file_size as u64;
    let requested_start = offset as u64;
    if requested_start >= file_size {
        return Err("FETCH_DATA offset is at or beyond EOF".into());
    }

    let start = (requested_start / CF_TRANSFER_ALIGNMENT) * CF_TRANSFER_ALIGNMENT;
    let requested_end = requested_start.saturating_add(length as u64).min(file_size);
    if requested_end <= start {
        return Err("FETCH_DATA range does not overlap the file".into());
    }
    let rounded_end = requested_end
        .saturating_add(CF_TRANSFER_ALIGNMENT - 1)
        .checked_div(CF_TRANSFER_ALIGNMENT)
        .unwrap_or(0)
        .saturating_mul(CF_TRANSFER_ALIGNMENT)
        .min(file_size);
    let transfer_length = rounded_end.saturating_sub(start);
    if transfer_length == 0 {
        return Err("FETCH_DATA transfer range is empty".into());
    }
    Ok((start, transfer_length))
}

/// Splits `[start, start + total_length)` into streaming windows up to `window_bytes`.
pub fn plan_stream_windows(start: u64, total_length: u64, window_bytes: u64) -> Vec<(u64, u64)> {
    if total_length == 0 || window_bytes == 0 {
        return Vec::new();
    }
    let mut windows = Vec::new();
    let mut offset = start;
    let mut remaining = total_length;
    while remaining > 0 {
        let chunk = remaining.min(window_bytes);
        windows.push((offset, chunk));
        offset = offset.saturating_add(chunk);
        remaining -= chunk;
    }
    windows
}

/// Maps an HTTP status code from DriveServer into a Cloud Files failure category.
pub fn classify_http_status(status: u16) -> FetchFailureKind {
    match status {
        401 | 403 | 423 => FetchFailureKind::AccessDenied,
        408 | 429 | 500 | 501 | 503 | 504 => FetchFailureKind::NetworkUnavailable,
        502 => FetchFailureKind::Unsuccessful,
        _ => FetchFailureKind::Unsuccessful,
    }
}

/// Returns true when the aligned request belongs on the express worker lane.
pub fn is_express_transfer(aligned_length: u64) -> bool {
    aligned_length > 0 && aligned_length <= EXPRESS_QUEUE_MAX_BYTES
}

/// Maps a failure category into a short machine-readable code for Electron.
#[cfg(windows)]
fn failure_code(kind: &FetchFailureKind) -> &'static str {
    match kind {
        FetchFailureKind::Cancelled => "CANCELLED",
        FetchFailureKind::AccessDenied => "ACCESS_DENIED",
        FetchFailureKind::NetworkUnavailable => "NETWORK",
        FetchFailureKind::Unsuccessful => "UNSUCCESSFUL",
    }
}

/// Maps a failure category into a concrete Windows `NTSTATUS` for `CfExecute`.
#[cfg(windows)]
pub fn failure_ntstatus(kind: &FetchFailureKind) -> NTSTATUS {
    match kind {
        FetchFailureKind::Cancelled => STATUS_CLOUD_FILE_REQUEST_CANCELED,
        FetchFailureKind::AccessDenied => STATUS_CLOUD_FILE_ACCESS_DENIED,
        FetchFailureKind::NetworkUnavailable => STATUS_CLOUD_FILE_NETWORK_UNAVAILABLE,
        FetchFailureKind::Unsuccessful => STATUS_CLOUD_FILE_UNSUCCESSFUL,
    }
}

/// Encodes a relative remote path into an HTTP URI path while preserving slashes.
pub fn encode_path(path: &str) -> String {
    let mut out = String::new();
    for byte in path.replace('\\', "/").bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    if out.starts_with('/') {
        out
    } else {
        format!("/{out}")
    }
}

/// Generic dual-lane worker pool separating express (`<= 256 KiB`) from heavy transfers.
pub struct DualLanePool {
    express_tx: mpsc::Sender<QueuedTask>,
    heavy_tx: mpsc::Sender<QueuedTask>,
}

impl DualLanePool {
    pub fn new<F>(express_workers: usize, heavy_workers: usize, handler: F) -> Self
    where
        F: Fn(QueuedTask) + Send + Sync + 'static,
    {
        let handler = Arc::new(handler);
        let (express_tx, express_rx) = mpsc::channel::<QueuedTask>();
        let (heavy_tx, heavy_rx) = mpsc::channel::<QueuedTask>();
        spawn_lane(express_workers.max(1), express_rx, handler.clone());
        spawn_lane(heavy_workers.max(1), heavy_rx, handler);
        Self {
            express_tx,
            heavy_tx,
        }
    }

    pub fn submit(&self, express: bool, task: QueuedTask) -> Result<(), ()> {
        let sender = if express { &self.express_tx } else { &self.heavy_tx };
        sender.send(task).map_err(|_| ())
    }
}

fn spawn_lane<F>(worker_count: usize, rx: mpsc::Receiver<QueuedTask>, handler: Arc<F>)
where
    F: Fn(QueuedTask) + Send + Sync + 'static,
{
    let shared_rx = Arc::new(Mutex::new(rx));
    for _ in 0..worker_count {
        let rx_clone = shared_rx.clone();
        let handler_clone = handler.clone();
        std::thread::spawn(move || loop {
            let task = {
                let Ok(guard) = rx_clone.lock() else {
                    break;
                };
                guard.recv()
            };
            let Ok(task) = task else {
                break;
            };
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                handler_clone(task);
            }));
            if let Err(payload) = result {
                eprintln!("Hydration worker panic: {}", panic_text(payload));
            }
        });
    }
}

fn panic_text(value: Box<dyn std::any::Any + Send>) -> String {
    value
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| value.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into())
}

/// Task payload dispatched by [`DualLanePool`] (either Windows CFAPI job or test closure).
pub enum QueuedTask {
    #[cfg(windows)]
    CfApi(FetchJob),
    #[cfg_attr(windows, allow(dead_code))]
    Custom(Box<dyn FnOnce() + Send>),
}

/// Copies a Windows `CORRELATION_VECTOR` by value from callback memory so worker threads
/// never dereference stack-scoped pointers after `fetch_data` returns.
#[cfg(windows)]
pub unsafe fn copy_correlation_vector(ptr: *const CORRELATION_VECTOR) -> Option<CORRELATION_VECTOR> {
    if ptr.is_null() {
        return None;
    }
    Some(unsafe { *ptr })
}

/// One CFAPI hydration request detached from callback stack memory.
#[cfg(windows)]
pub struct FetchJob {
    pub path: Option<String>,
    pub range: Option<(u64, u64)>,
    pub file_size: i64,
    pub connection_key: CF_CONNECTION_KEY,
    pub transfer_key: i64,
    pub correlation_vector: Option<CORRELATION_VECTOR>,
    pub request_key: i64,
    pub base_url: String,
    pub token: String,
    pub cancelled: Arc<AtomicBool>,
}

#[cfg(windows)]
static HYDRATION_POOL: OnceLock<DualLanePool> = OnceLock::new();

#[cfg(windows)]
fn hydration_pool() -> &'static DualLanePool {
    HYDRATION_POOL.get_or_init(|| {
        DualLanePool::new(DEFAULT_EXPRESS_WORKERS, DEFAULT_HEAVY_WORKERS, |task| match task {
            QueuedTask::CfApi(job) => unsafe { run_fetch_job(job) },
            QueuedTask::Custom(closure) => closure(),
        })
    })
}

/// Routes a `FetchJob` to the express (`<= 256 KiB`) or heavy worker lane.
#[cfg(windows)]
pub fn enqueue_fetch_job(job: FetchJob) -> Result<(), ()> {
    let express = job
        .range
        .is_some_and(|(_, length)| is_express_transfer(length));
    hydration_pool().submit(express, QueuedTask::CfApi(job))
}

/// Immediate failure answer when the worker queue or job construction fails.
#[cfg(windows)]
pub unsafe fn complete_fetch_fallback(info: &CF_CALLBACK_INFO) {
    let fallback = aligned_transfer_range(0, 1, info.FileSize)
        .unwrap_or((0, (info.FileSize.max(0) as u64).min(CF_TRANSFER_ALIGNMENT)));
    let cv = unsafe { copy_correlation_vector(info.CorrelationVector) };
    unsafe {
        execute_transfer(
            info.ConnectionKey,
            info.TransferKey,
            cv.as_ref().map_or(ptr::null(), |v| v as *const _),
            info.RequestKey,
            fallback.0,
            &[],
            STATUS_CLOUD_FILE_UNSUCCESSFUL,
            fallback.1 as i64,
        );
    }
}

#[cfg(windows)]
struct ActiveFetchGuard {
    request_key: i64,
}

#[cfg(windows)]
impl Drop for ActiveFetchGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = active_fetches().lock() {
            map.remove(&self.request_key);
        }
    }
}

#[cfg(windows)]
unsafe fn run_fetch_job(job: FetchJob) {
    let _active_guard = ActiveFetchGuard {
        request_key: job.request_key,
    };
    let cv_ptr = job
        .correlation_vector
        .as_ref()
        .map_or(ptr::null(), |v| v as *const _);
    let (Some(path), Some((start, total_length))) = (job.path.as_deref(), job.range) else {
        let fallback = aligned_transfer_range(0, 1, job.file_size)
            .unwrap_or((0, (job.file_size.max(0) as u64).min(CF_TRANSFER_ALIGNMENT)));
        unsafe {
            execute_transfer(
                job.connection_key,
                job.transfer_key,
                cv_ptr,
                job.request_key,
                fallback.0,
                &[],
                STATUS_CLOUD_FILE_UNSUCCESSFUL,
                fallback.1 as i64,
            );
        }
        return;
    };

    let windows = plan_stream_windows(start, total_length, STREAM_WINDOW_BYTES);
    let mut completed_bytes: u64 = 0;

    for (win_start, win_len) in windows {
        if job.cancelled.load(Ordering::Acquire) {
            unsafe {
                execute_transfer(
                    job.connection_key,
                    job.transfer_key,
                    cv_ptr,
                    job.request_key,
                    win_start,
                    &[],
                    STATUS_CLOUD_FILE_REQUEST_CANCELED,
                    win_len as i64,
                );
            }
            global_rpc().emit_event(
                "hydrationError",
                json!({ "path": path, "error": "FETCH_DATA cancelado", "code": "CANCELLED" }),
            );
            return;
        }

        let win_end = win_start.saturating_add(win_len).saturating_sub(1);
        match drive_range_get_cancellable(&job.base_url, &job.token, path, win_start, win_end, &job.cancelled) {
            Ok(bytes) => {
                let len = bytes.len() as i64;
                unsafe {
                    execute_transfer(
                        job.connection_key,
                        job.transfer_key,
                        cv_ptr,
                        job.request_key,
                        win_start,
                        &bytes,
                        NTSTATUS(0),
                        len,
                    );
                }
                completed_bytes = completed_bytes.saturating_add(bytes.len() as u64);
                let _ = unsafe {
                    CfReportProviderProgress(
                        job.connection_key,
                        job.transfer_key,
                        total_length as i64,
                        completed_bytes.min(total_length) as i64,
                    )
                };
                global_rpc().emit_event(
                    "hydrationProgress",
                    json!({
                        "path": path,
                        "bytesDone": completed_bytes,
                        "bytesTotal": total_length,
                        "fileSize": job.file_size,
                    }),
                );
            }
            Err((kind, error)) => {
                eprintln!("FETCH_DATA failed ({path} {win_start}-{win_end}): {error}");
                unsafe {
                    execute_transfer(
                        job.connection_key,
                        job.transfer_key,
                        cv_ptr,
                        job.request_key,
                        win_start,
                        &[],
                        failure_ntstatus(&kind),
                        win_len as i64,
                    );
                }
                global_rpc().emit_event(
                    "hydrationError",
                    json!({ "path": path, "error": error, "code": failure_code(&kind) }),
                );
                return;
            }
        }
    }

    global_rpc().emit_event(
        "hydrationDone",
        json!({ "path": path, "bytesTotal": total_length }),
    );
}

#[cfg(windows)]
unsafe fn execute_transfer(
    connection_key: CF_CONNECTION_KEY,
    transfer_key: i64,
    correlation_vector: *const windows::Win32::System::CorrelationVector::CORRELATION_VECTOR,
    request_key: i64,
    offset: u64,
    bytes: &[u8],
    status: NTSTATUS,
    transfer_length: i64,
) {
    let mut operation = CF_OPERATION_INFO {
        StructSize: std::mem::size_of::<CF_OPERATION_INFO>() as u32,
        Type: CF_OPERATION_TYPE_TRANSFER_DATA,
        ConnectionKey: connection_key,
        TransferKey: transfer_key,
        CorrelationVector: correlation_vector,
        SyncStatus: ptr::null(),
        RequestKey: request_key,
    };
    let transfer = CF_OPERATION_PARAMETERS_0_0 {
        Flags: CF_OPERATION_TRANSFER_DATA_FLAG_NONE,
        CompletionStatus: status,
        Buffer: if bytes.is_empty() { ptr::null() } else { bytes.as_ptr().cast() },
        Offset: offset as i64,
        Length: transfer_length,
    };
    let mut parameters = CF_OPERATION_PARAMETERS {
        ParamSize: (std::mem::offset_of!(CF_OPERATION_PARAMETERS, Anonymous)
            + std::mem::size_of::<CF_OPERATION_PARAMETERS_0_0>()) as u32,
        Anonymous: CF_OPERATION_PARAMETERS_0 {
            TransferData: transfer,
        },
    };
    if let Err(error) = unsafe { CfExecute(&mut operation, &mut parameters) } {
        eprintln!("CfExecute TRANSFER_DATA failed: {error}");
    }
}

#[cfg(windows)]
fn drive_range_get_cancellable(
    base_url: &str,
    token: &str,
    remote_path: &str,
    start: u64,
    end: u64,
    cancelled: &AtomicBool,
) -> Result<Vec<u8>, (FetchFailureKind, String)> {
    let authority = base_url
        .strip_prefix("http://")
        .ok_or((FetchFailureKind::Unsuccessful, "DriveServer URL must use http".to_string()))?;
    let (host_port, _) = authority.split_once('/').unwrap_or((authority, ""));
    let (host, port) = host_port
        .rsplit_once(':')
        .ok_or((FetchFailureKind::Unsuccessful, "DriveServer URL must include port".to_string()))?;
    let port: u16 = port
        .parse()
        .map_err(|_| (FetchFailureKind::Unsuccessful, "invalid DriveServer port".to_string()))?;
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return Err((
            FetchFailureKind::AccessDenied,
            "DriveServer must bind to loopback".to_string(),
        ));
    }
    let address = (host.trim_matches(['[', ']']), port)
        .to_socket_addrs()
        .map_err(|e| (FetchFailureKind::NetworkUnavailable, e.to_string()))?
        .next()
        .ok_or((
            FetchFailureKind::NetworkUnavailable,
            "DriveServer loopback did not resolve".to_string(),
        ))?;

    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(10))
        .map_err(|e| (FetchFailureKind::NetworkUnavailable, format!("connect DriveServer: {e}")))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .map_err(|e| (FetchFailureKind::NetworkUnavailable, e.to_string()))?;
    stream
        .set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(|e| (FetchFailureKind::NetworkUnavailable, e.to_string()))?;

    let uri = encode_path(remote_path);
    write!(
        stream,
        "GET {uri} HTTP/1.1\r\nHost: {host_port}\r\nAuthorization: Bearer {token}\r\nRange: bytes={start}-{end}\r\nX-TeleVault-Hydration: 1\r\nConnection: close\r\n\r\n"
    )
    .map_err(|e| (FetchFailureKind::NetworkUnavailable, e.to_string()))?;

    let mut response = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        if cancelled.load(Ordering::Acquire) {
            return Err((FetchFailureKind::Cancelled, "FETCH_DATA cancelado".to_string()));
        }
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => response.extend_from_slice(&buf[..n]),
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                return Err((
                    FetchFailureKind::NetworkUnavailable,
                    "HTTP_READ_TIMEOUT: DriveServer response timed out".to_string(),
                ));
            }
            Err(e) => {
                return Err((
                    FetchFailureKind::NetworkUnavailable,
                    format!("read DriveServer response: {e}"),
                ))
            }
        }
    }

    let split = response
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or((
            FetchFailureKind::NetworkUnavailable,
            "HTTP_HEADERS_MISSING: DriveServer closed before sending HTTP headers".to_string(),
        ))?;
    let headers = std::str::from_utf8(&response[..split])
        .map_err(|e| (FetchFailureKind::Unsuccessful, e.to_string()))?;
    let status = headers
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or((FetchFailureKind::NetworkUnavailable, "invalid HTTP status".to_string()))?;
    let content_range = headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-range").then(|| value.trim().to_string())
    });
    let body = response.split_off(split + 4);
    if status != 206 {
        let detail = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .map(|value| {
                let code = value.get("code").and_then(|v| v.as_str()).unwrap_or("HTTP_ERROR");
                let message = value.get("error").and_then(|v| v.as_str()).unwrap_or("DriveServer rejected hydration");
                format!("{code}: {message}")
            })
            .unwrap_or_else(|| format!("DriveServer Range GET returned HTTP {status}, expected 206"));
        return Err((classify_http_status(status), detail));
    }

    let expected = end.saturating_sub(start) + 1;
    let expected_range = format!("bytes {start}-{end}/");
    if !content_range.as_deref().is_some_and(|value| value.starts_with(&expected_range)) {
        return Err((
            FetchFailureKind::Unsuccessful,
            "HTTP_RANGE_MISMATCH: DriveServer Content-Range does not match request".to_string(),
        ));
    }
    if body.len() as u64 != expected {
        return Err((
            FetchFailureKind::Unsuccessful,
            format!("HTTP_TRUNCATED_BODY: DriveServer returned {} bytes, expected {expected}", body.len()),
        ));
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_transfer_range_to_4k_boundaries() {
        let (offset, length) = aligned_transfer_range(5000, 100, 40_000).unwrap();
        assert_eq!((offset, length), (4096, 4096));
        assert_eq!(offset % CF_TRANSFER_ALIGNMENT, 0);
        assert_eq!(length % CF_TRANSFER_ALIGNMENT, 0);
    }

    #[test]
    fn clamps_transfer_range_at_eof_and_allows_short_final_chunk() {
        let (offset, length) = aligned_transfer_range(8192, 4096, 10_000).unwrap();
        assert_eq!((offset, length), (8192, 1808));
        assert_eq!(offset + length, 10_000);
    }

    #[test]
    fn rejects_empty_or_beyond_eof_fetches() {
        assert!(aligned_transfer_range(0, 0, 4096).is_err());
        assert!(aligned_transfer_range(4096, 1, 4096).is_err());
    }

    #[test]
    fn percent_encodes_each_path_segment_but_preserves_slashes() {
        assert_eq!(encode_path("/My folder/á.txt"), "/My%20folder/%C3%A1.txt");
    }

    #[test]
    fn plans_512k_aligned_streaming_windows_and_short_eof_tail() {
        let total = 2 * STREAM_WINDOW_BYTES + 12_345;
        let windows = plan_stream_windows(4096, total, STREAM_WINDOW_BYTES);
        assert_eq!(
            windows,
            vec![
                (4096, STREAM_WINDOW_BYTES),
                (4096 + STREAM_WINDOW_BYTES, STREAM_WINDOW_BYTES),
                (4096 + 2 * STREAM_WINDOW_BYTES, 12_345),
            ]
        );
    }

    #[test]
    fn maps_http_statuses_and_express_threshold() {
        assert_eq!(classify_http_status(401), FetchFailureKind::AccessDenied);
        assert_eq!(classify_http_status(403), FetchFailureKind::AccessDenied);
        assert_eq!(classify_http_status(423), FetchFailureKind::AccessDenied);
        assert_eq!(classify_http_status(503), FetchFailureKind::NetworkUnavailable);
        assert_eq!(classify_http_status(502), FetchFailureKind::Unsuccessful);
        assert!(is_express_transfer(4096));
        assert!(is_express_transfer(EXPRESS_QUEUE_MAX_BYTES));
        assert!(!is_express_transfer(EXPRESS_QUEUE_MAX_BYTES + 4096));
    }

    #[test]
    fn routes_express_requests_under_256k_ahead_of_blocked_heavy_lane() {
        let (heavy_started_tx, heavy_started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let (express_done_tx, express_done_rx) = std::sync::mpsc::channel();

        let pool = DualLanePool::new(1, 1, |task| {
            if let QueuedTask::Custom(job) = task {
                job();
            }
        });

        let heavy_rx = release_rx.clone();
        pool.submit(
            false,
            QueuedTask::Custom(Box::new(move || {
                let _ = heavy_started_tx.send(());
                let _ = heavy_rx.lock().unwrap().recv();
            })),
        )
        .unwrap();

        heavy_started_rx.recv().unwrap();

        pool.submit(
            true,
            QueuedTask::Custom(Box::new(move || {
                let _ = express_done_tx.send(true);
            })),
        )
        .unwrap();

        assert!(express_done_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("express task should complete while heavy lane is blocked"));
        let _ = release_tx.send(());
    }

    #[cfg(windows)]
    #[test]
    fn copies_correlation_vector_by_value_and_survives_source_mutation() {
        let mut source = Box::new(CORRELATION_VECTOR {
            Version: 2,
            Vector: [0; 129],
        });
        source.Vector[0] = b't' as i8;
        source.Vector[1] = b'v' as i8;

        let copied = unsafe { copy_correlation_vector(&*source as *const CORRELATION_VECTOR) };
        drop(source);

        let cv = copied.expect("non-null pointer should copy CORRELATION_VECTOR by value");
        assert_eq!(cv.Version, 2);
        assert_eq!(cv.Vector[0], b't' as i8);
        assert_eq!(cv.Vector[1], b'v' as i8);
        assert!(unsafe { copy_correlation_vector(ptr::null()) }.is_none());
    }
}
