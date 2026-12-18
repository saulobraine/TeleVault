use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use serde_json::Value;
use televault_core::{CoreRuntime, RuntimeStatus};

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
