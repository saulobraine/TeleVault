use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi::bindgen_prelude::{Buffer, Function, Promise};
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;
use serde_json::Value;
use televault_core::{
    CoreError, CoreErrorCode, CoreRuntime, RuntimeStatus, TransferCheckpointStore, TransferControl,
    TransferDirection, TransferExecutor, TransferFailure, TransferProgress,
    TransferProtocolContext, TransferQueue, TransferRecord, TransferRetryPolicy, TransferTransport,
    UploadPartCheckpointStore, Zeroizing,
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

/// Bounded, serialized bridge for asynchronous JavaScript transport callbacks.
/// The callback must resolve to a validated transport result JSON envelope.
#[napi]
pub struct NativeTransportBridge {
    callback: ThreadsafeFunction<String, Promise<String>, (String,), napi::Status, false, true, 1>,
    gate: tokio::sync::Mutex<()>,
}

#[napi]
impl NativeTransportBridge {
    #[napi(constructor)]
    pub fn new(callback: Function<'_, (String,), Promise<String>>) -> napi::Result<Self> {
        let callback = callback
            .build_threadsafe_function::<String>()
            .weak::<true>()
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

type JsTransportCallback =
    ThreadsafeFunction<String, Promise<String>, (String,), napi::Status, false, true, 1>;

/// JavaScript transport adapter used by the real core TransferExecutor.
/// Callback calls are serialized and each request is tied to one queue record.
struct JsTransferTransport {
    callback: Mutex<Option<Arc<JsTransportCallback>>>,
    gate: tokio::sync::Mutex<()>,
    active_progress: Arc<Mutex<HashMap<String, TransferProgress>>>,
}

impl JsTransferTransport {
    fn release_callback(&self) -> napi::Result<()> {
        let _callback = self.callback.lock().map_err(native_error)?.take();
        Ok(())
    }

    fn current_callback(&self) -> Result<Arc<JsTransportCallback>, TransferFailure> {
        self.callback
            .lock()
            .map_err(|error| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::Internal,
                    format!("JavaScript transport callback lock failed: {error}"),
                ))
            })?
            .clone()
            .ok_or_else(|| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    "NativeTransferExecutor is closed",
                ))
            })
    }
}

struct ActiveProgressGuard {
    active_progress: Arc<Mutex<HashMap<String, TransferProgress>>>,
    transfer_id: String,
}

impl Drop for ActiveProgressGuard {
    fn drop(&mut self) {
        if let Ok(mut active_progress) = self.active_progress.lock() {
            active_progress.remove(&self.transfer_id);
        }
    }
}

impl TransferTransport for JsTransferTransport {
    fn supports_protocol_context(&self) -> bool {
        true
    }

    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        self.execute_with_context(transfer, None, control, progress)
    }

    fn execute_with_context<'a>(
        &'a self,
        transfer: TransferRecord,
        protocol: Option<TransferProtocolContext>,
        control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            control
                .wait_until_running()
                .await
                .map_err(TransferFailure::permanent)?;

            let transfer_id = transfer.id.clone();
            {
                let mut active_progress = self.active_progress.lock().map_err(|error| {
                    TransferFailure::permanent(CoreError::new(
                        CoreErrorCode::Internal,
                        format!("Active progress registry lock failed: {error}"),
                    ))
                })?;
                if active_progress.contains_key(&transfer_id) {
                    return Err(TransferFailure::permanent(CoreError::new(
                        CoreErrorCode::TransferConflict,
                        "Transfer already has an active progress reporter",
                    )));
                }
                active_progress.insert(transfer_id.clone(), progress);
            }
            let _progress_guard = ActiveProgressGuard {
                active_progress: Arc::clone(&self.active_progress),
                transfer_id,
            };

            let request = serde_json::json!({
                "schemaVersion": 1,
                "transfer": transfer,
                "protocolContext": protocol,
            });
            let request_json = serde_json::to_string(&request).map_err(|error| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::Internal,
                    format!("Unable to serialize native transfer request: {error}"),
                ))
            })?;
            validate_transport_request(&request_json).map_err(|error| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    error.to_string(),
                ))
            })?;

            let _guard = self.gate.lock().await;
            let callback = self.current_callback()?;
            let promise = callback
                .call_async_catch(request_json)
                .await
                .map_err(|error| {
                    TransferFailure::permanent(CoreError::new(
                        CoreErrorCode::Internal,
                        format!("JavaScript transport callback failed: {error}"),
                    ))
                })?;
            let response = promise.await.map_err(|error| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::Internal,
                    format!("JavaScript transport promise rejected: {error}"),
                ))
            })?;
            let response = validate_transport_response(&response).map_err(|error| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    error.to_string(),
                ))
            })?;
            let value: Value = serde_json::from_str(&response).map_err(|error| {
                TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    error.to_string(),
                ))
            })?;

            if value["ok"] == true {
                let confirmed_bytes = value["confirmedBytes"].as_u64().ok_or_else(|| {
                    TransferFailure::permanent(CoreError::new(
                        CoreErrorCode::InvalidTransferState,
                        "Transport success omitted confirmedBytes",
                    ))
                })?;
                // A pause requested while the JS operation was in flight takes
                // effect before the executor commits completion. The adapter can
                // still implement finer-grained pause inside its own operation.
                if let Err(error) = control.wait_until_running().await
                    && error.code != CoreErrorCode::TransferCancelled
                {
                    return Err(TransferFailure::permanent(error));
                }
                // A transport acknowledgement is authoritative even if a cancel
                // request arrived after the remote side accepted the operation.
                Ok(confirmed_bytes)
            } else {
                let retryable = value["retryable"].as_bool().unwrap_or(false);
                let message = value["message"]
                    .as_str()
                    .unwrap_or("JavaScript transport failed");
                let error = CoreError::new(CoreErrorCode::Internal, message);
                Err(if retryable {
                    TransferFailure::retryable(error)
                } else {
                    TransferFailure::permanent(error)
                })
            }
        })
    }
}

static ACTIVE_EXECUTOR_JOURNALS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

/// Prevents two native executor instances in this process from holding stale
/// in-memory snapshots for the same journal.
struct ExecutorJournalLease {
    path: PathBuf,
}

struct ExecutorRunGuard<'a>(&'a AtomicBool);

struct ExecutorOperationGuard<'a>(&'a AtomicUsize);

impl Drop for ExecutorOperationGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Drop for ExecutorRunGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl ExecutorJournalLease {
    fn acquire(path: &str) -> napi::Result<Self> {
        let canonical_path = std::fs::canonicalize(path).map_err(native_error)?;
        let active = ACTIVE_EXECUTOR_JOURNALS.get_or_init(|| Mutex::new(HashSet::new()));
        let mut active = active.lock().map_err(native_error)?;
        if !active.insert(canonical_path.clone()) {
            return Err(native_error(
                "A NativeTransferExecutor already owns this checkpoint journal",
            ));
        }
        Ok(Self {
            path: canonical_path,
        })
    }
}

impl Drop for ExecutorJournalLease {
    fn drop(&mut self) {
        if let Some(active) = ACTIVE_EXECUTOR_JOURNALS.get()
            && let Ok(mut active) = active.lock()
        {
            active.remove(&self.path);
        }
    }
}

/// N-API façade over the actual core executor. It owns one queue state and one
/// checkpoint journal; JavaScript supplies only the transport operation.
#[napi]
pub struct NativeTransferExecutor {
    executor: Arc<TransferExecutor>,
    transport: JsTransferTransport,
    active_progress: Arc<Mutex<HashMap<String, TransferProgress>>>,
    control: TransferControl,
    journal_lease: Mutex<Option<ExecutorJournalLease>>,
    closed: AtomicBool,
    running: AtomicBool,
    active_operations: AtomicUsize,
}

#[napi]
impl NativeTransferExecutor {
    #[napi(constructor)]
    pub fn new(
        max_attempts: u32,
        checkpoint_path: String,
        initial_delay_ms: u32,
        max_delay_ms: u32,
        multiplier: u32,
        callback: Function<'_, (String,), Promise<String>>,
        part_checkpoint_directory: Option<String>,
    ) -> napi::Result<Self> {
        if checkpoint_path.trim().is_empty() {
            return Err(native_error(
                "Transfer executor checkpoint path is required",
            ));
        }
        let checkpoints = TransferCheckpointStore::open(&checkpoint_path).map_err(native_error)?;
        let journal_lease = ExecutorJournalLease::acquire(&checkpoint_path)?;
        let queue = checkpoints
            .load()
            .map_err(native_error)?
            .unwrap_or_else(|| TransferQueue::new(max_attempts));
        let retry = TransferRetryPolicy::new(
            u64::from(initial_delay_ms),
            u64::from(max_delay_ms),
            multiplier,
        )
        .map_err(native_error)?;
        let callback = callback
            .build_threadsafe_function::<String>()
            .weak::<true>()
            .max_queue_size::<1>()
            .build_callback::<(String,), _>(|context| Ok((context.value,)))?;
        let active_progress = Arc::new(Mutex::new(HashMap::new()));
        let mut executor = TransferExecutor::new(queue, checkpoints, retry);
        if let Some(directory) = part_checkpoint_directory {
            if directory.trim().is_empty() {
                return Err(native_error(
                    "Telegram part checkpoint directory cannot be empty",
                ));
            }
            executor = executor
                .with_upload_part_checkpoint_store(UploadPartCheckpointStore::new(directory));
        }
        Ok(Self {
            executor: Arc::new(executor),
            transport: JsTransferTransport {
                callback: Mutex::new(Some(Arc::new(callback))),
                gate: tokio::sync::Mutex::new(()),
                active_progress: Arc::clone(&active_progress),
            },
            active_progress,
            control: TransferControl::new(),
            journal_lease: Mutex::new(Some(journal_lease)),
            closed: AtomicBool::new(false),
            running: AtomicBool::new(false),
            active_operations: AtomicUsize::new(0),
        })
    }

    fn begin_operation(&self) -> napi::Result<ExecutorOperationGuard<'_>> {
        if self.closed.load(Ordering::Acquire) {
            return Err(native_error("NativeTransferExecutor is closed"));
        }
        self.active_operations.fetch_add(1, Ordering::AcqRel);
        if self.closed.load(Ordering::Acquire) {
            self.active_operations.fetch_sub(1, Ordering::AcqRel);
            return Err(native_error("NativeTransferExecutor is closed"));
        }
        Ok(ExecutorOperationGuard(&self.active_operations))
    }

    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        if self.active_operations.load(Ordering::Acquire) != 0 {
            self.closed.store(false, Ordering::Release);
            return Err(native_error(
                "Cannot close NativeTransferExecutor while an operation is active",
            ));
        }
        let callback_result = self.transport.release_callback();
        let lease_result = self
            .journal_lease
            .lock()
            .map_err(native_error)
            .map(|mut lease| {
                lease.take();
            });
        callback_result?;
        lease_result
    }

    #[napi]
    pub async fn enqueue(
        &self,
        id: String,
        direction: String,
        total_bytes: f64,
    ) -> napi::Result<String> {
        let _operation = self.begin_operation()?;
        let direction = parse_transfer_direction(&direction)?;
        let total_bytes = js_safe_integer(total_bytes)?;
        let record = self
            .executor
            .enqueue(id, direction, total_bytes)
            .await
            .map_err(native_error)?;
        serde_json::to_string(&record).map_err(native_error)
    }

    /// Persists transport-confirmed progress and resolves only after the core
    /// journal has been durably updated. The JS transport callback can call this
    /// method while its corresponding runNext operation is awaiting the callback.
    #[napi(js_name = "reportProgress")]
    pub async fn report_progress(&self, id: String, confirmed_bytes: f64) -> napi::Result<()> {
        let _operation = self.begin_operation()?;
        let confirmed_bytes = js_safe_integer(confirmed_bytes)?;
        let progress = self
            .active_progress
            .lock()
            .map_err(native_error)?
            .get(&id)
            .cloned()
            .ok_or_else(|| {
                native_error("No active native transfer matches this progress report")
            })?;
        progress
            .report_async(confirmed_bytes)
            .await
            .map_err(native_error)
    }

    /// Persists one Telegram part confirmation and resolves only after both the
    /// sparse part checkpoint and aggregate transfer journal are durable.
    #[napi(js_name = "reportPartConfirmed")]
    pub async fn report_part_confirmed(&self, id: String, part_index: f64) -> napi::Result<()> {
        let _operation = self.begin_operation()?;
        let part_index = js_safe_non_negative_integer(part_index)?;
        let progress = self
            .active_progress
            .lock()
            .map_err(native_error)?
            .get(&id)
            .cloned()
            .ok_or_else(|| {
                native_error("No active native transfer matches this part confirmation")
            })?;
        progress
            .report_part_confirmed_async(part_index)
            .await
            .map_err(native_error)
    }

    #[napi(js_name = "runNext")]
    pub async fn run_next(
        &self,
        protocol_context_json: Option<String>,
    ) -> napi::Result<Option<String>> {
        let _operation = self.begin_operation()?;
        self.running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| {
                native_error("NativeTransferExecutor already has an active runNext call")
            })?;
        let _run_guard = ExecutorRunGuard(&self.running);
        let protocol = protocol_context_json
            .as_deref()
            .map(parse_protocol_context)
            .transpose()?;
        let record = self
            .executor
            .run_next_with_context(&self.transport, protocol, self.control.clone())
            .await
            .map_err(native_error)?;
        record
            .map(|record| serde_json::to_string(&record).map_err(native_error))
            .transpose()
    }

    #[napi]
    pub async fn snapshot(&self) -> napi::Result<String> {
        let _operation = self.begin_operation()?;
        serde_json::to_string(&self.executor.queue_snapshot().await).map_err(native_error)
    }

    #[napi]
    pub fn pause(&self) -> napi::Result<()> {
        let _operation = self.begin_operation()?;
        self.control.pause().map_err(native_error)
    }

    #[napi]
    pub fn resume(&self) -> napi::Result<()> {
        let _operation = self.begin_operation()?;
        self.control.resume().map_err(native_error)
    }

    #[napi]
    pub fn cancel(&self) -> napi::Result<()> {
        let _operation = self.begin_operation()?;
        self.control.cancel().map_err(native_error)
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferProtocolContextEnvelope {
    schema_version: u32,
    protocol: TransferProtocolContext,
}

fn parse_protocol_context(json: &str) -> napi::Result<TransferProtocolContext> {
    const MAX_PROTOCOL_CONTEXT_BYTES: usize = 64 * 1024;
    if json.len() > MAX_PROTOCOL_CONTEXT_BYTES {
        return Err(native_error(
            "Transfer protocol context exceeds the 64 KiB limit",
        ));
    }
    let envelope: TransferProtocolContextEnvelope =
        serde_json::from_str(json).map_err(native_error)?;
    if envelope.schema_version != 1 {
        return Err(native_error(
            "Unsupported transfer protocol context schema version",
        ));
    }
    Ok(envelope.protocol)
}

fn js_safe_non_negative_integer(value: f64) -> napi::Result<u64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    if !value.is_finite() || value.fract() != 0.0 || value < 0.0 || value > MAX_SAFE_INTEGER {
        return Err(native_error(
            "Part index must be a non-negative JavaScript safe integer",
        ));
    }
    Ok(value as u64)
}

fn parse_transfer_direction(direction: &str) -> napi::Result<TransferDirection> {
    match direction {
        "upload" => Ok(TransferDirection::Upload),
        "download" => Ok(TransferDirection::Download),
        _ => Err(native_error(
            "Transfer direction must be upload or download",
        )),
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
    let password = Zeroizing::new(password.to_vec());
    let salt = salt.to_vec();
    tokio::task::spawn_blocking(move || {
        televault_core::crypto::derive_master_key(password.as_slice(), &salt, n, r, p)
    })
    .await
    .map_err(native_error)?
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
    let master_key = Zeroizing::new(master_key.to_vec());
    let json = Zeroizing::new(json.to_vec());
    tokio::task::spawn_blocking(move || {
        televault_core::index_crypto::encrypt_index_payload(master_key.as_slice(), json.as_slice())
    })
    .await
    .map_err(native_error)?
    .map(Buffer::from)
    .map_err(native_error)
}

#[napi(js_name = "decryptIndexPayload")]
pub async fn decrypt_index_payload(master_key: Buffer, payload: Buffer) -> napi::Result<Buffer> {
    let master_key = Zeroizing::new(master_key.to_vec());
    let payload = payload.to_vec();
    tokio::task::spawn_blocking(move || {
        televault_core::index_crypto::decrypt_index_payload(master_key.as_slice(), &payload)
    })
    .await
    .map_err(native_error)?
    .map(Buffer::from)
    .map_err(native_error)
}

#[napi(js_name = "exportVaultKeyPayload")]
pub async fn export_vault_key_payload(
    master_key: Buffer,
    vault_json: String,
    export_password: Option<String>,
) -> napi::Result<String> {
    let master_key = Zeroizing::new(master_key.to_vec());
    let export_password = export_password.map(Zeroizing::new);
    tokio::task::spawn_blocking(move || {
        let vault: Value = serde_json::from_str(&vault_json).map_err(|error| error.to_string())?;
        televault_core::key_export::export_vault_key_payload(
            master_key.as_slice(),
            &vault,
            export_password.as_deref().map(String::as_str),
        )
    })
    .await
    .map_err(native_error)?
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
    let raw = Zeroizing::new(raw.to_vec());
    let export_password = export_password.map(Zeroizing::new);
    let imported = tokio::task::spawn_blocking(move || {
        televault_core::key_export::import_vault_key_payload(
            raw.as_slice(),
            export_password.as_deref().map(String::as_str),
        )
    })
    .await
    .map_err(native_error)?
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
mod transfer_input_tests {
    use super::{js_safe_integer, parse_transfer_direction};
    use televault_core::TransferDirection;

    #[test]
    fn executor_validates_transfer_direction_and_javascript_safe_byte_counts() {
        assert_eq!(
            parse_transfer_direction("upload").unwrap(),
            TransferDirection::Upload
        );
        assert_eq!(
            parse_transfer_direction("download").unwrap(),
            TransferDirection::Download
        );
        assert!(parse_transfer_direction("telegram").is_err());

        assert_eq!(js_safe_integer(1.0).unwrap(), 1);
        assert_eq!(
            js_safe_integer(9_007_199_254_740_991.0).unwrap(),
            9_007_199_254_740_991
        );
        assert!(js_safe_integer(0.0).is_err());
        assert!(js_safe_integer(-1.0).is_err());
        assert!(js_safe_integer(1.5).is_err());
        assert!(js_safe_integer(f64::NAN).is_err());
        assert!(js_safe_integer(9_007_199_254_740_992.0).is_err());
    }
}

#[cfg(test)]
mod protocol_context_input_tests {
    use super::{js_safe_non_negative_integer, parse_protocol_context};
    use televault_core::TransferProtocolContext;

    const VALID_CONTEXT: &str = r#"{"schemaVersion":1,"protocol":{"kind":"telegramUpload","context":{"checkpointTarget":{"fileId":"file-123","totalParts":2,"partBytes":64,"contentSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","ownerId":"bot-1","dcId":4},"totalBytes":100,"resumedParts":[0]}}}"#;

    #[test]
    fn parses_versioned_telegram_context_and_accepts_zero_based_part_zero() {
        let context = parse_protocol_context(VALID_CONTEXT).unwrap();
        let TransferProtocolContext::TelegramUpload(context) = context;
        assert_eq!(context.checkpoint_target.file_id, "file-123");
        assert_eq!(context.resumed_parts, std::collections::BTreeSet::from([0]));
        context.validate().unwrap();
        assert_eq!(js_safe_non_negative_integer(0.0).unwrap(), 0);
    }

    #[test]
    fn rejects_unknown_fields_malformed_context_and_unsafe_part_indexes() {
        assert!(parse_protocol_context(r#"{"schemaVersion":1,"protocol":{"kind":"telegramUpload","context":{}},"extra":true}"#).is_err());
        assert!(parse_protocol_context(r#"{"schemaVersion":1,"protocol":{"kind":"telegramUpload","context":{"checkpointTarget":{"fileId":"f","totalParts":2,"partBytes":64,"contentSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","ownerId":null,"dcId":null},"totalBytes":100,"resumedParts":[],"extra":true}}}"#).is_err());
        assert!(
            parse_protocol_context(
                r#"{"schemaVersion":2,"protocol":{"kind":"telegramUpload","context":{}}}"#
            )
            .is_err()
        );
        assert!(
            parse_protocol_context(
                r#"{"schemaVersion":1,"protocol":{"kind":"unknown","context":{}}}"#
            )
            .is_err()
        );
        assert!(parse_protocol_context(&format!("{}{}", " ".repeat(64 * 1024), "{}")).is_err());
        assert!(js_safe_non_negative_integer(-1.0).is_err());
        assert!(js_safe_non_negative_integer(1.5).is_err());
        assert!(js_safe_non_negative_integer(9_007_199_254_740_992.0).is_err());
    }
}

#[cfg(test)]
mod executor_journal_lease_tests {
    use super::ExecutorJournalLease;

    #[test]
    fn one_live_executor_owns_a_journal_until_closed() {
        let path = std::env::temp_dir().join(format!(
            "televault-executor-lease-{}.journal",
            std::process::id()
        ));
        std::fs::write(&path, b"").unwrap();
        let path = path.to_string_lossy().into_owned();

        let first = ExecutorJournalLease::acquire(&path).unwrap();
        assert!(
            ExecutorJournalLease::acquire(&path).is_err(),
            "a second live executor must not hold a stale in-memory queue for the same journal"
        );

        drop(first);
        let second = ExecutorJournalLease::acquire(&path).unwrap();
        drop(second);
        let _ = std::fs::remove_file(&path);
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
