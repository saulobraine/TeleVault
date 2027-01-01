//! NDJSON IPC channel between the CFAPI sidecar and the Electron host.
//! Separates inbound host commands (`action`) from correlated RPC replies (`reqId`)
//! and emits asynchronous events (`{"event":...}`) without blocking callbacks.

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Result of classifying one inbound NDJSON line from stdin.
#[derive(Debug, PartialEq)]
pub enum InboundMessage {
    /// Host -> sidecar command carrying an `action`.
    Command(Value),
    /// Host -> sidecar reply to an earlier `{"reqId":...,"rpc":...}` request.
    RpcReply { request_id: u64, payload: Value },
    /// Empty or whitespace-only line.
    Empty,
}

/// Thread-safe line sink for NDJSON output; injectable for unit tests.
pub trait LineSink: Send + Sync {
    fn write_json(&self, value: &Value);
}

/// Standard output implementation of [`LineSink`].
#[derive(Default)]
pub struct StdoutLineSink {
    lock: Mutex<()>,
}

impl LineSink for StdoutLineSink {
    fn write_json(&self, value: &Value) {
        let Ok(_guard) = self.lock.lock() else {
            return;
        };
        let stdout = io::stdout();
        let mut handle = stdout.lock();
        let _ = writeln!(handle, "{value}");
        let _ = handle.flush();
    }
}

const MAX_RECENT_RPC_HISTORY: usize = 256;

#[derive(Clone)]
struct EndedRpcMeta {
    method: String,
    started_at: Instant,
}

struct PendingRpcGuard<'a> {
    pending: &'a Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    recent: &'a Mutex<RecentRpcHistory>,
    request_id: u64,
    method: String,
    started_at: Instant,
    completed: bool,
}

impl Drop for PendingRpcGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&self.request_id);
        }
        if self.completed {
            return;
        }
        if let Ok(mut history) = self.recent.lock() {
            history.record(self.request_id, self.method.clone(), self.started_at);
        }
    }
}

#[derive(Default)]
struct RecentRpcHistory {
    order: VecDeque<u64>,
    entries: HashMap<u64, EndedRpcMeta>,
}

impl RecentRpcHistory {
    fn record(&mut self, request_id: u64, method: String, started_at: Instant) {
        if self.entries.contains_key(&request_id) {
            return;
        }
        while self.order.len() >= MAX_RECENT_RPC_HISTORY {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(request_id);
        self.entries.insert(request_id, EndedRpcMeta { method, started_at });
    }

    fn take(&mut self, request_id: u64) -> Option<EndedRpcMeta> {
        self.entries.remove(&request_id)
    }
}

/// Correlates sidecar-initiated RPC requests with asynchronous stdin replies.
pub struct RpcChannel {
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, mpsc::Sender<Value>>>,
    recent: Mutex<RecentRpcHistory>,
    sink: Arc<dyn LineSink>,
}

impl RpcChannel {
    /// Creates an RPC channel backed by the given NDJSON output sink.
    pub fn new(sink: Arc<dyn LineSink>) -> Self {
        Self {
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            recent: Mutex::new(RecentRpcHistory::default()),
            sink,
        }
    }

    /// Emits an async event (`{"event": name, ...}`) to Electron.
    pub fn emit_event(&self, event_name: &str, details: Value) {
        let mut map = match details {
            Value::Object(obj) => obj,
            other => {
                let mut wrapper = serde_json::Map::new();
                wrapper.insert("data".to_string(), other);
                wrapper
            }
        };
        map.insert("event".to_string(), Value::String(event_name.to_string()));
        self.sink.write_json(&Value::Object(map));
    }

    /// Sends an RPC request and waits until a matching `reqId` reply arrives or cancels.
    pub fn call_rpc(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancelled: Option<&AtomicBool>,
    ) -> Result<Value, String> {
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut map = self.pending.lock().map_err(|_| "RPC lock poisoned")?;
            map.insert(request_id, tx);
        }
        let started_at = Instant::now();
        let mut guard = PendingRpcGuard {
            pending: &self.pending,
            recent: &self.recent,
            request_id,
            method: method.to_string(),
            started_at,
            completed: false,
        };

        let request = build_rpc_request(request_id, method, params);
        self.sink.write_json(&request);
        let result = wait_for_reply(&rx, timeout, cancelled, method);
        if result.is_ok() {
            guard.completed = true;
        }
        result
    }

    /// Delivers an inbound RPC reply to its waiting caller; returns true if matched.
    pub fn resolve_reply(&self, request_id: u64, payload: Value) -> bool {
        let sender = match self.pending.lock() {
            Ok(mut map) => map.remove(&request_id),
            Err(_) => None,
        };
        let Some(tx) = sender else {
            return false;
        };
        tx.send(payload).is_ok()
    }

    /// Formats diagnostic details (`method` and `elapsed_ms`) for an unmatched reply when known.
    pub fn describe_unmatched_reply(&self, request_id: u64) -> String {
        let meta = match self.recent.lock() {
            Ok(mut history) => history.take(request_id),
            Err(_) => None,
        };
        let Some(meta) = meta else {
            return String::new();
        };
        let elapsed_ms = meta.started_at.elapsed().as_millis();
        format!(" method={} elapsed_ms={elapsed_ms}", meta.method)
    }
}

fn build_rpc_request(request_id: u64, method: &str, params: Value) -> Value {
    let mut map = match params {
        Value::Object(obj) => obj,
        _ => serde_json::Map::new(),
    };
    map.insert("reqId".to_string(), Value::from(request_id));
    map.insert("rpc".to_string(), Value::String(method.to_string()));
    Value::Object(map)
}

fn wait_for_reply(
    rx: &mpsc::Receiver<Value>,
    timeout: Duration,
    cancelled: Option<&AtomicBool>,
    method: &str,
) -> Result<Value, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err(format!("RPC {method} cancelled"));
        }
        let now = Instant::now();
        if now >= deadline {
            return Err(format!("RPC {method} timed out"));
        }
        let step = (deadline - now).min(Duration::from_millis(50));
        match rx.recv_timeout(step) {
            Ok(value) => return Ok(value),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(format!("RPC {method} channel disconnected"));
            }
        }
    }
}

/// Classifies one trimmed stdin line into a command or an RPC reply.
pub fn parse_inbound_line(line: &str) -> Result<InboundMessage, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(InboundMessage::Empty);
    }
    let value: Value = serde_json::from_str(trimmed).map_err(|e| format!("invalid JSON: {e}"))?;
    let reply_id = value
        .get("rpcReply")
        .and_then(Value::as_u64)
        .or_else(|| value.get("reqId").and_then(Value::as_u64));
    if value.get("action").is_none() {
        if let Some(request_id) = reply_id {
            return Ok(InboundMessage::RpcReply {
                request_id,
                payload: value,
            });
        }
    }
    Ok(InboundMessage::Command(value))
}

static GLOBAL_SINK: OnceLock<Arc<dyn LineSink>> = OnceLock::new();
static GLOBAL_RPC: OnceLock<Arc<RpcChannel>> = OnceLock::new();

/// Returns the process-wide NDJSON sink.
pub fn global_sink() -> Arc<dyn LineSink> {
    GLOBAL_SINK
        .get_or_init(|| Arc::new(StdoutLineSink::default()))
        .clone()
}

/// Returns the process-wide RPC channel.
pub fn global_rpc() -> Arc<RpcChannel> {
    GLOBAL_RPC
        .get_or_init(|| Arc::new(RpcChannel::new(global_sink())))
        .clone()
}

/// Emits a JSON command response (`{"id":...,"ok":...}`).
pub fn send_command_response(id: &Value, result: Result<Value, String>) {
    let payload = match result {
        Ok(value) => json!({ "id": id, "ok": true, "result": value }),
        Err(error) => json!({ "id": id, "ok": false, "error": error }),
    };
    global_sink().write_json(&payload);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct MemorySink {
        lines: Mutex<Vec<Value>>,
    }

    impl LineSink for MemorySink {
        fn write_json(&self, value: &Value) {
            self.lines.lock().unwrap().push(value.clone());
        }
    }

    #[test]
    fn routes_command_vs_rpc_reply_and_ignores_empty_lines() {
        assert_eq!(parse_inbound_line("   ").unwrap(), InboundMessage::Empty);

        let cmd = parse_inbound_line(r#"{"id":1,"action":"querySyncRootRegistration"}"#).unwrap();
        assert!(matches!(cmd, InboundMessage::Command(_)));

        let reply = parse_inbound_line(r#"{"reqId":42,"ok":true,"items":[]}"#).unwrap();
        assert_eq!(
            reply,
            InboundMessage::RpcReply {
                request_id: 42,
                payload: json!({"reqId": 42, "ok": true, "items": []})
            }
        );

        let host_reply = parse_inbound_line(r#"{"rpcReply":77,"ok":true,"entries":[]}"#).unwrap();
        assert_eq!(
            host_reply,
            InboundMessage::RpcReply {
                request_id: 77,
                payload: json!({"rpcReply": 77, "ok": true, "entries": []})
            }
        );

        assert!(parse_inbound_line("{bad json").is_err());
    }

    #[test]
    fn rpc_call_emits_request_and_resolves_correlated_reply() {
        let sink = Arc::new(MemorySink::default());
        let channel = Arc::new(RpcChannel::new(sink.clone()));
        let worker_channel = channel.clone();

        let handle = std::thread::spawn(move || {
            worker_channel.call_rpc(
                "fetchPlaceholders",
                json!({"dir": "docs", "pattern": "*"}),
                Duration::from_secs(2),
                None,
            )
        });

        for _ in 0..1_000 {
            if !sink.lines.lock().unwrap().is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        let sent = sink.lines.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        let req_id = sent[0]["reqId"].as_u64().expect("reqId emitted");
        assert_eq!(sent[0]["rpc"], "fetchPlaceholders");
        assert_eq!(sent[0]["dir"], "docs");

        assert!(channel.resolve_reply(req_id, json!({"ok": true, "items": [{"name": "a.txt"}]})));
        let response = handle.join().unwrap().unwrap();
        assert_eq!(response["items"][0]["name"], "a.txt");
    }

    #[test]
    fn emit_event_writes_ndjson_event_line() {
        let sink = Arc::new(MemorySink::default());
        let channel = RpcChannel::new(sink.clone());
        channel.emit_event("renameCompletion", json!({"oldPath": "a.txt", "path": "b.txt"}));
        let lines = sink.lines.lock().unwrap();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["event"], "renameCompletion");
        assert_eq!(lines[0]["oldPath"], "a.txt");
        assert_eq!(lines[0]["path"], "b.txt");
    }

    #[test]
    fn unmatched_reply_reports_method_and_elapsed_ms_after_timeout() {
        let sink = Arc::new(MemorySink::default());
        let channel = RpcChannel::new(sink.clone());

        let result = channel.call_rpc(
            "fetchPlaceholders",
            json!({"dir": "docs", "pattern": "*"}),
            Duration::from_millis(20),
            None,
        );
        assert!(result.is_err());

        let sent = sink.lines.lock().unwrap().clone();
        let req_id = sent[0]["reqId"].as_u64().expect("reqId emitted");
        assert!(!channel.resolve_reply(req_id, json!({"ok": true, "entries": []})));
        let detail = channel.describe_unmatched_reply(req_id);
        assert!(
            detail.contains("method=fetchPlaceholders"),
            "expected method in diagnostic, got: {detail}"
        );
        assert!(
            detail.contains("elapsed_ms="),
            "expected elapsed_ms in diagnostic, got: {detail}"
        );
        assert_eq!(channel.describe_unmatched_reply(req_id), "");
    }
}
