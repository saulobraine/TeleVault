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

fn main() {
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
    if std::env::var_os("TELEVAULT_CFAPI_READ_ONLY").as_deref() != Some(std::ffi::OsStr::new("1")) {
        let _ = callbacks::execute_command(&json!({ "action": "disconnectSyncRoot" }));
    }
}
