use napi::bindgen_prelude::{Buffer, Function, Promise};
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;
use serde_json::Value;
use televault_core::{
    CoreRuntime, RuntimeStatus, TransferCheckpointStore, TransferControl, TransferDirection,
    TransferQueue,
};

fn native_error(error: impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(error.to_string())
}

#[napi(js_name = "coreVersion")]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

#[napi]
pub struct NativeRuntime {
    runtime: CoreRuntime,
}

#[napi]
impl NativeRuntime {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            runtime: CoreRuntime::new(),
        }
    }

    #[napi]
    pub async fn start(&self) -> napi::Result<()> {
        self.runtime
            .start()
            .await
            .map_err(|error| napi::Error::from_reason(format!("{}: {}", error.code, error.message)))
    }

    #[napi]
    pub async fn stop(&self) -> napi::Result<()> {
        self.runtime
            .stop()
            .await
            .map_err(|error| napi::Error::from_reason(format!("{}: {}", error.code, error.message)))
    }

    #[napi]
    pub async fn status(&self) -> String {
        match self.runtime.status().await {
            RuntimeStatus::Stopped => "stopped",
            RuntimeStatus::Running => "running",
            RuntimeStatus::ShuttingDown => "shutting_down",
        }
        .to_owned()
    }
}

impl Default for NativeRuntime {
    fn default() -> Self {
        Self::new()
    }
}

/// Native cooperative control handle shared by Rust and JavaScript transport workers.
#[napi]
pub struct NativeTransferControl {
    control: TransferControl,
}

#[napi]
impl NativeTransferControl {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            control: TransferControl::new(),
        }
    }

    #[napi]
    pub fn pause(&self) -> napi::Result<()> {
        self.control.pause().map_err(native_error)
    }

    #[napi]
    pub fn resume(&self) -> napi::Result<()> {
        self.control.resume().map_err(native_error)
    }

    #[napi]
    pub fn cancel(&self) -> napi::Result<()> {
        self.control.cancel().map_err(native_error)
    }

    #[napi(js_name = "isCancelled")]
    pub fn is_cancelled(&self) -> bool {
        self.control.is_cancelled()
    }

    #[napi(js_name = "waitUntilRunning")]
    pub async fn wait_until_running(&self) -> napi::Result<()> {
        self.control
            .wait_until_running()
            .await
            .map_err(native_error)
    }
}

impl Default for NativeTransferControl {
    fn default() -> Self {
        Self::new()
    }
}

/// JSON-serialized queue boundary for JavaScript orchestration. The native
/// executor/transport bridge is intentionally a separate, later capability.
#[napi]
pub struct NativeTransferQueue {
    queue: std::sync::Mutex<TransferQueue>,
    checkpoints: Option<TransferCheckpointStore>,
}

#[napi]
impl NativeTransferQueue {
    #[napi(constructor)]
    pub fn new(max_attempts: u32, checkpoint_path: Option<String>) -> napi::Result<Self> {
        let checkpoints = checkpoint_path
            .map(TransferCheckpointStore::open)
            .transpose()
            .map_err(native_error)?;
        let queue = match checkpoints
            .as_ref()
            .map(TransferCheckpointStore::load)
            .transpose()
        {
            Ok(Some(Some(queue))) => queue,
            Ok(Some(None)) | Ok(None) => TransferQueue::new(max_attempts),
            Err(error) => return Err(native_error(error)),
        };
        Ok(Self {
            queue: std::sync::Mutex::new(queue),
            checkpoints,
        })
    }

    #[napi]
    pub fn enqueue(&self, id: String, direction: String, total_bytes: f64) -> napi::Result<String> {
        let direction = match direction.as_str() {
            "upload" => TransferDirection::Upload,
            "download" => TransferDirection::Download,
            _ => {
                return Err(native_error(
                    "Transfer direction must be upload or download",
                ));
            }
        };
        let total_bytes = js_safe_integer(total_bytes)?;
        self.transition(|queue| queue.enqueue(id, direction, total_bytes))
    }

    #[napi(js_name = "startNext")]
    pub fn start_next(&self) -> napi::Result<Option<String>> {
        let mut queue = self.queue.lock().map_err(native_error)?;
        let mut candidate = queue.clone();
        let record = candidate.start_next().map_err(native_error)?;
        if record.is_some() {
            self.persist(&candidate)?;
            *queue = candidate;
        }
        record
            .map(|record| serde_json::to_string(&record).map_err(native_error))
            .transpose()
    }

    #[napi]
    pub fn pause(&self, id: String) -> napi::Result<String> {
        self.transition(|queue| queue.pause(&id))
    }

    #[napi]
    pub fn resume(&self, id: String) -> napi::Result<String> {
        self.transition(|queue| queue.resume(&id))
    }

    #[napi]
    pub fn cancel(&self, id: String) -> napi::Result<String> {
        self.transition(|queue| queue.cancel(&id))
    }

    #[napi]
    pub fn snapshot(&self) -> napi::Result<String> {
        let queue = self.queue.lock().map_err(native_error)?;
        queue.to_json().map_err(native_error)
    }
}

impl NativeTransferQueue {
    fn persist(&self, queue: &TransferQueue) -> napi::Result<()> {
        if let Some(checkpoints) = &self.checkpoints {
            checkpoints.save(queue).map_err(native_error)?;
        }
        Ok(())
    }

    fn transition(
        &self,
        operation: impl FnOnce(
            &mut TransferQueue,
        ) -> televault_core::CoreResult<televault_core::TransferRecord>,
    ) -> napi::Result<String> {
        let mut queue = self.queue.lock().map_err(native_error)?;
        let mut candidate = queue.clone();
        let record = operation(&mut candidate).map_err(native_error)?;
        self.persist(&candidate)?;
        *queue = candidate;
        serde_json::to_string(&record).map_err(native_error)
    }
}

/// Bounded, serialized bridge for asynchronous JavaScript transport callbacks.
/// The callback must resolve to a validated transport result JSON envelope.
#[napi]
pub struct NativeTransportBridge {
    callback: ThreadsafeFunction<String, Promise<String>, (String,), napi::Status, false, false, 1>,
    gate: tokio::sync::Mutex<()>,
}

#[napi]
impl NativeTransportBridge {
    #[napi(constructor)]
    pub fn new(callback: Function<'_, (String,), Promise<String>>) -> napi::Result<Self> {
        let callback = callback
            .build_threadsafe_function::<String>()
            .max_queue_size::<1>()
            .build_callback::<(String,), _>(|context| Ok((context.value,)))?;
        Ok(Self {
            callback,
            gate: tokio::sync::Mutex::new(()),
        })
    }

    /// Sends one request to JavaScript and awaits its Promise without blocking
    /// the Node event loop. Calls are serialized to provide bounded backpressure.
    #[napi]
    pub async fn execute(&self, request_json: String) -> napi::Result<String> {
        validate_transport_request(&request_json)?;
        let _guard = self.gate.lock().await;
        let response = self
            .callback
            .call_async_catch(request_json)
            .await
            .map_err(native_error)?;
        let response = response.await.map_err(native_error)?;
        validate_transport_response(&response)
    }
}

fn validate_transport_request(request: &str) -> napi::Result<()> {
    if request.len() > 16 * 1024 * 1024 {
        return Err(native_error("Transport request exceeds the 16 MiB limit"));
    }
    let value: Value = serde_json::from_str(request).map_err(native_error)?;
    if !value.is_object() {
        return Err(native_error("Transport request must be a JSON object"));
    }
    Ok(())
}

fn validate_transport_response(response: &str) -> napi::Result<String> {
    if response.len() > 16 * 1024 * 1024 {
        return Err(native_error("Transport response exceeds the 16 MiB limit"));
    }
    let value: Value = serde_json::from_str(response).map_err(native_error)?;
    let object = value
        .as_object()
        .ok_or_else(|| native_error("Transport response must be a JSON object"))?;
    match object.get("ok").and_then(Value::as_bool) {
        Some(true) => {
            if object.len() != 2 || !object.contains_key("confirmedBytes") {
                return Err(native_error(
                    "Successful transport response only accepts ok and confirmedBytes",
                ));
            }
            let confirmed_bytes = object
                .get("confirmedBytes")
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    native_error("Successful transport response requires confirmedBytes")
                })?;
            if confirmed_bytes > 9_007_199_254_740_991 {
                return Err(native_error(
                    "confirmedBytes exceeds the JavaScript safe integer limit",
                ));
            }
        }
        Some(false) => {
            if object.len() != 3
                || !object.contains_key("retryable")
                || !object.contains_key("message")
                || object.get("retryable").and_then(Value::as_bool).is_none()
                || object
                    .get("message")
                    .and_then(Value::as_str)
                    .is_none_or(|message| message.trim().is_empty() || message.len() > 4096)
            {
                return Err(native_error(
                    "Failed transport response requires retryable and a non-empty message",
                ));
            }
        }
        None => return Err(native_error("Transport response requires boolean ok")),
    }
    Ok(response.to_owned())
}

fn js_safe_integer(value: f64) -> napi::Result<u64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if !value.is_finite() || value.fract() != 0.0 || value <= 0.0 || value > MAX_SAFE_INTEGER {
        return Err(native_error(
            "Byte count must be a positive JavaScript safe integer",
        ));
    }
    Ok(value as u64)
}

#[napi(js_name = "deriveMasterKey")]
pub async fn derive_master_key(
    password: Buffer,
    salt: Buffer,
    n: u32,
    r: u32,
    p: u32,
) -> napi::Result<Buffer> {
    televault_core::crypto::derive_master_key(&password, &salt, n, r, p)
        .map(Buffer::from)
        .map_err(native_error)
}

#[napi(js_name = "generateFileKey")]
pub fn generate_file_key() -> Buffer {
    Buffer::from(televault_core::crypto::generate_file_key())
}

#[napi(js_name = "createKeyCheck")]
pub fn create_key_check(master_key: Buffer) -> napi::Result<String> {
    let value = televault_core::crypto::create_key_check(&master_key).map_err(native_error)?;
    serde_json::to_string(&value).map_err(native_error)
}

#[napi(js_name = "verifyKeyCheck")]
pub fn verify_key_check(master_key: Buffer, envelope_json: String) -> napi::Result<bool> {
    let envelope: Value = serde_json::from_str(&envelope_json).map_err(native_error)?;
    televault_core::crypto::verify_key_check(&master_key, &envelope).map_err(native_error)
}

#[napi(js_name = "wrapFileKey")]
pub fn wrap_file_key(
    master_key: Buffer,
    file_key: Buffer,
    file_id: String,
) -> napi::Result<String> {
    let value = televault_core::crypto::wrap_file_key(&master_key, &file_key, &file_id)
        .map_err(native_error)?;
    serde_json::to_string(&value).map_err(native_error)
}

#[napi(js_name = "unwrapFileKey")]
pub fn unwrap_file_key(
    master_key: Buffer,
    envelope_json: String,
    file_id: String,
) -> napi::Result<Buffer> {
    let envelope: Value = serde_json::from_str(&envelope_json).map_err(native_error)?;
    televault_core::crypto::unwrap_file_key(&master_key, &envelope, &file_id)
        .map(Buffer::from)
        .map_err(native_error)
}

#[napi(js_name = "encryptBlock")]
pub fn encrypt_block(
    file_key: Buffer,
    plaintext: Buffer,
    metadata_json: String,
) -> napi::Result<Buffer> {
    let metadata: televault_core::crypto::BlockAad =
        serde_json::from_str(&metadata_json).map_err(native_error)?;
    televault_core::crypto::encrypt_block(&file_key, &plaintext, &metadata)
        .map(Buffer::from)
        .map_err(native_error)
}

#[napi(js_name = "decryptBlock")]
pub fn decrypt_block(
    file_key: Buffer,
    encrypted: Buffer,
    metadata_json: String,
) -> napi::Result<Buffer> {
    let metadata: televault_core::crypto::BlockAad =
        serde_json::from_str(&metadata_json).map_err(native_error)?;
    televault_core::crypto::decrypt_block(&file_key, &encrypted, &metadata)
        .map(Buffer::from)
        .map_err(native_error)
}

#[napi(js_name = "encryptIndexPayload")]
pub async fn encrypt_index_payload(master_key: Buffer, json: Buffer) -> napi::Result<Buffer> {
    televault_core::index_crypto::encrypt_index_payload(&master_key, &json)
        .map(Buffer::from)
        .map_err(native_error)
}

#[napi(js_name = "decryptIndexPayload")]
pub async fn decrypt_index_payload(master_key: Buffer, payload: Buffer) -> napi::Result<Buffer> {
    televault_core::index_crypto::decrypt_index_payload(&master_key, &payload)
        .map(Buffer::from)
        .map_err(native_error)
}

#[napi(js_name = "exportVaultKeyPayload")]
pub async fn export_vault_key_payload(
    master_key: Buffer,
    vault_json: String,
    export_password: Option<String>,
) -> napi::Result<String> {
    let vault: Value = serde_json::from_str(&vault_json).map_err(native_error)?;
    televault_core::key_export::export_vault_key_payload(
        &master_key,
        &vault,
        export_password.as_deref(),
    )
    .map_err(native_error)
}

#[allow(non_snake_case)]
#[napi(object)]
pub struct ImportedVaultKey {
    pub master_key: Buffer,
    pub vault_json: Option<String>,
    pub encrypted: bool,
}

#[napi(js_name = "importVaultKeyPayload")]
pub async fn import_vault_key_payload(
    raw: Buffer,
    export_password: Option<String>,
) -> napi::Result<ImportedVaultKey> {
    let imported =
        televault_core::key_export::import_vault_key_payload(&raw, export_password.as_deref())
            .map_err(native_error)?;
    let vault_json = imported
        .vault
        .map(|vault| serde_json::to_string(&vault))
        .transpose()
        .map_err(native_error)?;
    Ok(ImportedVaultKey {
        master_key: Buffer::from(imported.master_key),
        vault_json,
        encrypted: imported.encrypted,
    })
}

#[cfg(test)]
mod transport_bridge_tests {
    use super::{validate_transport_request, validate_transport_response};

    #[test]
    fn transport_bridge_accepts_typed_success_and_retryable_failure_envelopes() {
        assert_eq!(
            validate_transport_response(r#"{"ok":true,"confirmedBytes":4096}"#).unwrap(),
            r#"{"ok":true,"confirmedBytes":4096}"#
        );
        assert!(
            validate_transport_response(r#"{"ok":false,"retryable":true,"message":"FloodWait"}"#)
                .is_ok()
        );
    }

    #[test]
    fn transport_bridge_rejects_malformed_or_unsafe_envelopes() {
        assert!(validate_transport_response("[]").is_err());
        assert!(validate_transport_response(r#"{"ok":true}"#).is_err());
        assert!(
            validate_transport_response(r#"{"ok":true,"confirmedBytes":9007199254740992}"#)
                .is_err()
        );
        assert!(
            validate_transport_response(r#"{"ok":false,"retryable":true,"message":""}"#).is_err()
        );
        assert!(validate_transport_response(r#"{"ok":"yes"}"#).is_err());
        assert!(
            validate_transport_response(r#"{"ok":true,"confirmedBytes":1,"unexpected":true}"#)
                .is_err()
        );
    }

    #[test]
    fn transport_bridge_requires_bounded_json_object_requests() {
        assert!(validate_transport_request(r#"{"transferId":"t-1"}"#).is_ok());
        assert!(validate_transport_request("[]").is_err());
        assert!(validate_transport_request("not-json").is_err());
    }
}

#[cfg(test)]
mod transfer_queue_tests {
    use super::NativeTransferQueue;
    use serde_json::Value;

    #[test]
    fn native_queue_exposes_fifo_state_transitions_as_json() {
        let queue = NativeTransferQueue::new(3, None).unwrap();
        let first = queue
            .enqueue("first".into(), "upload".into(), 1024.0)
            .expect("first transfer should enqueue");
        let second = queue
            .enqueue("second".into(), "download".into(), 2048.0)
            .expect("second transfer should enqueue");

        assert_eq!(
            serde_json::from_str::<Value>(&first).unwrap()["status"],
            "queued"
        );
        assert_eq!(
            serde_json::from_str::<Value>(&second).unwrap()["direction"],
            "download"
        );

        let started = queue.start_next().expect("queue should start");
        let started: Value =
            serde_json::from_str(&started.expect("first item should start")).unwrap();
        assert_eq!(started["id"], "first");
        assert_eq!(started["status"], "running");

        let paused: Value = serde_json::from_str(&queue.pause("first".into()).unwrap()).unwrap();
        assert_eq!(paused["status"], "paused");
        let resumed: Value = serde_json::from_str(&queue.resume("first".into()).unwrap()).unwrap();
        assert_eq!(resumed["status"], "running");

        let snapshot: Value = serde_json::from_str(&queue.snapshot().unwrap()).unwrap();
        assert_eq!(snapshot["records"].as_array().unwrap().len(), 2);
        assert_eq!(snapshot["records"][0]["id"], "first");
        assert_eq!(snapshot["records"][1]["id"], "second");
    }

    #[test]
    fn native_queue_restores_durable_snapshot_after_reopen() {
        let path = std::env::temp_dir().join(format!(
            "televault-native-queue-{}-persist-reopen.journal",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));

        {
            let queue = NativeTransferQueue::new(3, Some(path.to_string_lossy().into_owned()))
                .expect("durable queue should open");
            queue
                .enqueue("persisted".into(), "upload".into(), 4096.0)
                .expect("enqueue should persist");
            queue.start_next().expect("start should persist");
        }

        let restored = NativeTransferQueue::new(3, Some(path.to_string_lossy().into_owned()))
            .expect("durable queue should reopen");
        let snapshot: Value = serde_json::from_str(&restored.snapshot().unwrap()).unwrap();
        assert_eq!(snapshot["records"][0]["id"], "persisted");
        assert_eq!(snapshot["records"][0]["status"], "running");

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(format!("{}.lock", path.display()));
    }

    #[test]
    fn native_queue_rejects_invalid_direction_and_unsafe_byte_counts() {
        let queue = NativeTransferQueue::new(2, None).unwrap();
        assert!(
            queue
                .enqueue("bad".into(), "telegram".into(), 10.0)
                .is_err()
        );
        assert!(
            queue
                .enqueue("bad".into(), "upload".into(), f64::NAN)
                .is_err()
        );
        assert!(
            queue
                .enqueue("bad".into(), "upload".into(), 9_007_199_254_740_992.0)
                .is_err()
        );
    }
}

#[cfg(test)]
mod transfer_control_tests {
    use super::NativeTransferControl;
    use std::time::Duration;

    #[tokio::test]
    async fn native_transfer_control_pauses_and_resumes_cooperatively() {
        let control = NativeTransferControl::new();
        control.pause().expect("pause should succeed");

        assert!(
            tokio::time::timeout(Duration::from_millis(20), control.wait_until_running())
                .await
                .is_err(),
            "wait_until_running must remain pending while paused"
        );

        control.resume().expect("resume should succeed");
        tokio::time::timeout(Duration::from_secs(1), control.wait_until_running())
            .await
            .expect("resume should wake the waiter")
            .expect("resumed control should be healthy");
    }

    #[tokio::test]
    async fn native_transfer_control_cancellation_is_terminal_and_wakes_waiters() {
        let control = NativeTransferControl::new();
        control.pause().expect("pause should succeed");
        control.cancel().expect("cancel should succeed");

        assert!(control.is_cancelled());
        assert!(control.wait_until_running().await.is_err());
        assert!(control.resume().is_err());
        assert!(control.pause().is_err());
    }
}
