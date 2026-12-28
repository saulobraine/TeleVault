use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use rand_core::{OsRng, RngCore};
use scrypt::{Params, scrypt};
use serde_json::{Value, json};
use zeroize::Zeroizing;
const IV: usize = 12;
const TAG: usize = 16;
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockAad {
    pub file_id: String,
    pub part_index: u32,
    pub block_index: u32,
    pub plain_len: u32,
}
fn decode(v: &Value, key: &str) -> Result<Vec<u8>, String> {
    let s = v[key].as_str().ok_or_else(|| format!("missing {key}"))?;
    base64::Engine::decode(&base64::engine::general_purpose::STANDARD, s).map_err(|e| e.to_string())
}
fn open(key: &[u8], iv: &[u8], ct: &[u8], tag: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if key.len() != 32 || iv.len() != IV || tag.len() != TAG {
        return Err("invalid AES-GCM key/IV/tag length".into());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let mut data = Zeroizing::new(ct.to_vec());
    data.extend_from_slice(tag);
    cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: data.as_slice(),
                aad,
            },
        )
        .map_err(|e| format!("AES-GCM authentication failed: {e}"))
}
pub fn derive_master_key(
    password: &[u8],
    salt: &[u8],
    n: u32,
    r: u32,
    p: u32,
) -> Result<Vec<u8>, String> {
    if password.is_empty()
        || salt.len() < 16
        || !n.is_power_of_two()
        || !(1024..=65536).contains(&n)
        || r == 0
        || r > 8
        || p == 0
        || p > 4
    {
        return Err("invalid scrypt input".into());
    }
    let log_n = (u32::BITS - 1 - n.leading_zeros()) as u8;
    let params = Params::new(log_n, r, p, 32).map_err(|e| e.to_string())?;
    let mut output = Zeroizing::new(vec![0; 32]);
    scrypt(password, salt, &params, output.as_mut_slice()).map_err(|e| e.to_string())?;
    Ok(std::mem::take(&mut *output))
}
fn has_valid_envelope_version(env: &Value) -> bool {
    match env.get("v") {
        None => true,
        Some(v) => v.as_u64() == Some(1),
    }
}
pub fn verify_key_check(key: &[u8], env: &Value) -> Result<bool, String> {
    if key.len() != 32 {
        return Err("master key must be 32 bytes".into());
    }
    if !env.is_object() || !has_valid_envelope_version(env) {
        return Ok(false);
    }
    let (iv, tag, ct) = match (decode(env, "iv"), decode(env, "tag"), decode(env, "ct")) {
        (Ok(i), Ok(t), Ok(c)) => (i, t, c),
        _ => return Ok(false),
    };
    let plaintext = match open(key, &iv, &ct, &tag, b"televault:keycheck") {
        Ok(plaintext) => Zeroizing::new(plaintext),
        Err(_) => return Ok(false),
    };
    Ok(plaintext.as_slice() == b"televault:keycheck:v1")
}
pub fn unwrap_file_key(key: &[u8], env: &Value, file_id: &str) -> Result<Vec<u8>, String> {
    if key.len() != 32 || file_id.trim().is_empty() {
        return Err("invalid key or file ID".into());
    }
    if !env.is_object() || !has_valid_envelope_version(env) {
        return Err("invalid envelope".into());
    }
    let iv = decode(env, "iv")?;
    let tag = decode(env, "tag")?;
    let ct = decode(env, "ct")?;
    let aad = format!("televault:fk:{file_id}");
    let mut result = Zeroizing::new(open(key, &iv, &ct, &tag, aad.as_bytes())?);
    if result.len() != 32 {
        return Err("unwrapped file key must be 32 bytes".into());
    }
    Ok(std::mem::take(&mut *result))
}
impl BlockAad {
    fn encode(&self) -> Result<Vec<u8>, String> {
        if self.file_id.is_empty() || self.file_id.len() > u32::MAX as usize {
            return Err("invalid file ID length".into());
        }
        if self.plain_len == 0 || self.plain_len > 1_048_548 {
            return Err("invalid plaintext block length".into());
        }
        let mut a = Vec::new();
        a.extend_from_slice(&(self.file_id.len() as u32).to_be_bytes());
        a.extend_from_slice(self.file_id.as_bytes());
        a.extend_from_slice(&self.part_index.to_be_bytes());
        a.extend_from_slice(&self.block_index.to_be_bytes());
        a.extend_from_slice(&self.plain_len.to_be_bytes());
        Ok(a)
    }
}
pub fn decrypt_block(key: &[u8], encrypted: &[u8], meta: &BlockAad) -> Result<Vec<u8>, String> {
    if key.len() != 32 || encrypted.len() <= IV + TAG || encrypted.len() > 1_048_576 {
        return Err("invalid encrypted block".into());
    }
    if meta.plain_len as usize != encrypted.len() - IV - TAG {
        return Err("plaintext length does not match block metadata".into());
    }
    let aad = meta.encode()?;
    open(
        key,
        &encrypted[..IV],
        &encrypted[IV..encrypted.len() - TAG],
        &encrypted[encrypted.len() - TAG..],
        &aad,
    )
}

fn seal(key: &[u8], iv: &[u8], plain: &[u8], aad: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
    if key.len() != 32 || iv.len() != IV {
        return Err("invalid AES-GCM key or IV length".into());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let encrypted = cipher
        .encrypt(Nonce::from_slice(iv), Payload { msg: plain, aad })
        .map_err(|e| format!("AES-GCM encryption failed: {e}"))?;
    let split = encrypted
        .len()
        .checked_sub(TAG)
        .ok_or("invalid GCM output")?;
    Ok((encrypted[..split].to_vec(), encrypted[split..].to_vec()))
}

fn random_iv() -> [u8; IV] {
    let mut iv = [0u8; IV];
    OsRng.fill_bytes(&mut iv);
    iv
}

pub fn generate_file_key() -> Vec<u8> {
    let mut key = vec![0u8; 32];
    OsRng.fill_bytes(&mut key);
    key
}

pub fn create_key_check(key: &[u8]) -> Result<Value, String> {
    if key.len() != 32 {
        return Err("master key must be 32 bytes".into());
    }
    let iv = random_iv();
    let (ct, tag) = seal(key, &iv, b"televault:keycheck:v1", b"televault:keycheck")?;
    Ok(json!({
        "v": 1,
        "iv": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, iv),
        "tag": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, tag),
        "ct": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, ct)
    }))
}

pub fn wrap_file_key(master_key: &[u8], file_key: &[u8], file_id: &str) -> Result<Value, String> {
    if master_key.len() != 32 || file_key.len() != 32 || file_id.trim().is_empty() {
        return Err("invalid master key, file key or file ID".into());
    }
    let iv = random_iv();
    let aad = format!("televault:fk:{file_id}");
    let (ct, tag) = seal(master_key, &iv, file_key, aad.as_bytes())?;
    Ok(json!({
        "v": 1,
        "iv": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, iv),
        "tag": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, tag),
        "ct": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, ct)
    }))
}

pub fn encrypt_block(key: &[u8], plain: &[u8], meta: &BlockAad) -> Result<Vec<u8>, String> {
    if key.len() != 32 || plain.is_empty() || plain.len() > 1_048_548 {
        return Err("invalid file key or plaintext block length".into());
    }
    if meta.plain_len as usize != plain.len() {
        return Err("plaintext length does not match block metadata".into());
    }
    let aad = meta.encode()?;
    let iv = random_iv();
    let (ct, tag) = seal(key, &iv, plain, &aad)?;
    let mut output = Vec::with_capacity(IV + ct.len() + TAG);
    output.extend_from_slice(&iv);
    output.extend_from_slice(&ct);
    output.extend_from_slice(&tag);
    Ok(output)
}
