#![cfg_attr(not(test), windows_subsystem = "windows")]
#![cfg_attr(not(windows), allow(dead_code))]

//! Minimal, real Windows Cloud Files provider sidecar.
//! Uses newline-delimited JSON on stdin/stdout with concurrent streaming hydration,
//! WinRT SyncRoot registration, real directory placeholders, and full lifecycle callbacks.

mod callbacks;
mod desktop_ini;
mod hydration_pool;
mod ipc;
mod placeholders;
mod usn_journal;
mod winrt_sync_root;

use ipc::{global_rpc, global_sink, parse_inbound_line, send_command_response, InboundMessage};
use serde_json::{json, Value};
use std::io::{self, BufRead};
use std::sync::mpsc;

fn dispatch_command(cmd: &Value) {
    let id = cmd.get("id").cloned().unwrap_or(Value::Null);
    #[cfg(windows)]
    let result = callbacks::execute_command(cmd);
    #[cfg(not(windows))]
    let result: Result<Value, String> = Err("CfApi sidecar can only run on Windows".into());
    send_command_response(&id, result);
}

fn parse_parent_pid(raw: Option<&str>) -> Option<u32> {
    let value = raw?.trim().parse::<u32>().ok()?;
    if value == 0 {
        return None;
    }
    Some(value)
}

#[cfg(windows)]
const WATCHDOG_DISCONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(800);

fn run_bounded_cleanup<F>(timeout: std::time::Duration, task: F) -> bool
where
    F: FnOnce() + Send + 'static,
{
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let spawned = std::thread::Builder::new()
        .name("parent-watchdog-disconnect".into())
        .spawn(move || {
            task();
            let _ = done_tx.send(());
        });
    if spawned.is_err() {
        return false;
    }
    done_rx.recv_timeout(timeout).is_ok()
}

#[cfg(windows)]
fn is_read_only_mode() -> bool {
    std::env::var_os("TELEVAULT_CFAPI_READ_ONLY").as_deref() == Some(std::ffi::OsStr::new("1"))
}

#[cfg(windows)]
fn disconnect_sync_root_best_effort(timeout: std::time::Duration) {
    if is_read_only_mode() {
        return;
    }
    let _ = run_bounded_cleanup(timeout, || {
        let _ = callbacks::execute_command(&json!({ "action": "disconnectSyncRoot" }));
    });
}

#[cfg(windows)]
fn exit_after_parent_loss() -> ! {
    disconnect_sync_root_best_effort(WATCHDOG_DISCONNECT_TIMEOUT);
    std::process::exit(0);
}

#[cfg(windows)]
fn spawn_parent_watchdog(parent_pid: u32) {
    let _ = std::thread::Builder::new()
        .name("parent-watchdog".into())
        .spawn(move || {
            use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
            use windows::Win32::System::Threading::{
                OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
            };

            let Ok(handle) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, parent_pid) }) else {
                exit_after_parent_loss();
            };
            let wait_result = unsafe { WaitForSingleObject(handle, INFINITE) };
            let _ = unsafe { CloseHandle(handle) };
            if wait_result == WAIT_OBJECT_0 {
                exit_after_parent_loss();
            }
        });
}

fn start_parent_watchdog_from_env() {
    let raw = std::env::var("TELEVAULT_PARENT_PID").ok();
    let Some(parent_pid) = parse_parent_pid(raw.as_deref()) else {
        return;
    };
    #[cfg(windows)]
    spawn_parent_watchdog(parent_pid);
}

fn main() {
    start_parent_watchdog_from_env();

    global_sink().write_json(&json!({
        "ready": true,
        "version": env!("CARGO_PKG_VERSION"),
    }));

    // Execute host commands on a dedicated worker so stdin stays free to deliver
    // correlated `reqId` RPC replies while callbacks or commands are running.
    let (cmd_tx, cmd_rx) = mpsc::channel::<Value>();
    let cmd_worker = std::thread::spawn(move || {
        while let Ok(cmd) = cmd_rx.recv() {
            dispatch_command(&cmd);
        }
    });

    let rpc = global_rpc();
    for line in io::stdin().lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("stdin read failed: {error}");
                break;
            }
        };
        match parse_inbound_line(&line) {
            Ok(InboundMessage::Empty) => continue,
            Ok(InboundMessage::RpcReply { request_id, payload }) => {
                if !rpc.resolve_reply(request_id, payload) {
                    let detail = rpc.describe_unmatched_reply(request_id);
                    eprintln!("unmatched RPC reply for reqId={request_id}{detail}");
                }
            }
            Ok(InboundMessage::Command(cmd)) => {
                if cmd_tx.send(cmd).is_err() {
                    break;
                }
            }
            Err(error) => {
                global_sink().write_json(&json!({ "ok": false, "error": error }));
            }
        }
    }

    drop(cmd_tx);
    let _ = cmd_worker.join();
    #[cfg(windows)]
    if !is_read_only_mode() {
        let _ = callbacks::execute_command(&json!({ "action": "disconnectSyncRoot" }));
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_parent_pid, run_bounded_cleanup};
    use std::time::Duration;

    #[test]
    fn parse_parent_pid_accepts_positive_u32_and_rejects_zero_or_invalid() {
        assert_eq!(parse_parent_pid(None), None);
        assert_eq!(parse_parent_pid(Some("")), None);
        assert_eq!(parse_parent_pid(Some("   ")), None);
        assert_eq!(parse_parent_pid(Some("0")), None);
        assert_eq!(parse_parent_pid(Some("-1")), None);
        assert_eq!(parse_parent_pid(Some("abc")), None);
        assert_eq!(parse_parent_pid(Some("46004")), Some(46004));
        assert_eq!(parse_parent_pid(Some("  1234\n")), Some(1234));
    }

    #[test]
    fn run_bounded_cleanup_returns_true_when_finished_and_false_on_timeout() {
        assert!(run_bounded_cleanup(Duration::from_millis(200), || {}));
        assert!(!run_bounded_cleanup(Duration::from_millis(40), || {
            std::thread::sleep(Duration::from_millis(250));
        }));
    }
}
