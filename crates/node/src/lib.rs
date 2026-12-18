use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use serde_json::Value;
use televault_core::{CoreRuntime, RuntimeStatus, TransferControl};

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
