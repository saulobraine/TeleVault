use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use sha2::Sha256;
use std::io::{Cursor, Read};

const KEY_SIZE: usize = 32;
const SALT_SIZE: usize = 32;
const IV_SIZE: usize = 12;
const TAG_SIZE: usize = 16;
const INDEX_MAGIC: &[u8; 5] = b"TVLT1";
const INDEX_HKDF_INFO: &[u8] = b"televault:index:v1";
const INDEX_HEADER_MIN: usize = 5 + SALT_SIZE + IV_SIZE + TAG_SIZE;
const COMPRESSED_MAGIC: &[u8; 5] = b"TVLZ1";
const COMPRESSED_VERSION: u8 = 1;
pub const MAX_DECOMPRESSED_INDEX_BYTES: usize = 64 * 1024 * 1024;

fn derive_index_key(master_key: &[u8], salt: &[u8]) -> Result<[u8; KEY_SIZE], String> {
    if master_key.len() != KEY_SIZE || salt.len() != SALT_SIZE {
        return Err("invalid master key or index salt length".into());
    }
    let hkdf = Hkdf::<Sha256>::new(Some(salt), master_key);
    let mut output = [0u8; KEY_SIZE];
    hkdf.expand(INDEX_HKDF_INFO, &mut output)
        .map_err(|_| "HKDF output length is invalid".to_owned())?;
    Ok(output)
}
fn seal(key: &[u8], iv: &[u8], plain: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    cipher
        .encrypt(Nonce::from_slice(iv), Payload { msg: plain, aad })
        .map_err(|e| format!("index AES-GCM encryption failed: {e}"))
}
fn open(key: &[u8], iv: &[u8], encrypted: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: encrypted,
                aad,
            },
        )
        .map_err(|e| format!("index AES-GCM authentication failed: {e}"))
}
fn compress_index_payload(raw: &[u8]) -> Result<Vec<u8>, String> {
    if raw.is_empty() {
        return Ok(raw.to_vec());
    }
    let compressed = zstd::stream::encode_all(Cursor::new(raw), 5).map_err(|e| e.to_string())?;
    if compressed.len().saturating_add(6) >= raw.len() {
        return Ok(raw.to_vec());
    }
    let mut output = Vec::with_capacity(6 + compressed.len());
    output.extend_from_slice(COMPRESSED_MAGIC);
    output.push(COMPRESSED_VERSION);
    output.extend_from_slice(&compressed);
    Ok(output)
}
fn decompress_index_payload(payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() < 6 || &payload[..5] != COMPRESSED_MAGIC {
        if payload.len() > MAX_DECOMPRESSED_INDEX_BYTES {
            return Err(format!(
                "index payload exceeds {} byte limit",
                MAX_DECOMPRESSED_INDEX_BYTES
            ));
        }
        return Ok(payload.to_vec());
    }
    if payload[5] != COMPRESSED_VERSION {
        return Err(format!("unsupported TVLZ1 version: {}", payload[5]));
    }
    let decoder = zstd::stream::read::Decoder::new(Cursor::new(&payload[6..]))
        .map_err(|e| format!("invalid Zstandard index frame: {e}"))?;
    let mut limited = decoder.take((MAX_DECOMPRESSED_INDEX_BYTES + 1) as u64);
    let mut output = Vec::new();
    if let Err(error) = limited.read_to_end(&mut output) {
        output.fill(0);
        return Err(format!("Zstandard index decompression failed: {error}"));
    }
    if output.len() > MAX_DECOMPRESSED_INDEX_BYTES {
        let actual_size = output.len();
        output.fill(0);
        return Err(format!(
            "decompressed index exceeds {} byte limit (received {actual_size})",
            MAX_DECOMPRESSED_INDEX_BYTES
        ));
    }
    Ok(output)
}
pub fn is_encrypted_index_payload(payload: &[u8]) -> bool {
    payload.len() >= INDEX_HEADER_MIN && payload.starts_with(INDEX_MAGIC)
}

/// Encrypts JSON bytes in TVLT1 format with fresh OS-generated salt and nonce.
pub fn encrypt_index_payload(master_key: &[u8], json: &[u8]) -> Result<Vec<u8>, String> {
    if master_key.len() != KEY_SIZE {
        return Err("master key must be 32 bytes".into());
    }
    serde_json::from_slice::<serde_json::Value>(json)
        .map_err(|e| format!("index plaintext must be valid JSON: {e}"))?;
    let salt = {
        let mut v = [0u8; SALT_SIZE];
        OsRng.fill_bytes(&mut v);
        v
    };
    let iv = {
        let mut v = [0u8; IV_SIZE];
        OsRng.fill_bytes(&mut v);
        v
    };
    let mut plain = compress_index_payload(json)?;
    let mut aad = Vec::with_capacity(INDEX_MAGIC.len() + SALT_SIZE);
    aad.extend_from_slice(INDEX_MAGIC);
    aad.extend_from_slice(&salt);
    let mut key = match derive_index_key(master_key, &salt) {
        Ok(key) => key,
        Err(error) => {
            plain.fill(0);
            return Err(error);
        }
    };
    let result = seal(&key, &iv, &plain, &aad);
    key.fill(0);
    plain.fill(0);
    let encrypted = result?;
    let mut output = Vec::with_capacity(INDEX_MAGIC.len() + SALT_SIZE + IV_SIZE + encrypted.len());
    output.extend_from_slice(INDEX_MAGIC);
    output.extend_from_slice(&salt);
    output.extend_from_slice(&iv);
    output.extend_from_slice(&encrypted);
    Ok(output)
}

/// Opens TVLT1, including legacy payloads whose authenticated body was raw JSON.
pub fn decrypt_index_payload(master_key: &[u8], payload: &[u8]) -> Result<Vec<u8>, String> {
    if master_key.len() != KEY_SIZE {
        return Err("master key must be 32 bytes".into());
    }
    if payload.len() < INDEX_HEADER_MIN {
        return Err("encrypted index payload is truncated".into());
    }
    if !payload.starts_with(INDEX_MAGIC) {
        return Err("invalid encrypted index header (expected TVLT1)".into());
    }
    let salt_start = INDEX_MAGIC.len();
    let salt_end = salt_start + SALT_SIZE;
    let iv_end = salt_end + IV_SIZE;
    if payload.len() - TAG_SIZE < iv_end {
        return Err("encrypted index payload is truncated".into());
    }
    let salt = &payload[salt_start..salt_end];
    let iv = &payload[salt_end..iv_end];
    let encrypted = &payload[iv_end..];
    let mut aad = Vec::with_capacity(INDEX_MAGIC.len() + SALT_SIZE);
    aad.extend_from_slice(INDEX_MAGIC);
    aad.extend_from_slice(salt);
    let mut key = derive_index_key(master_key, salt)?;
    let opened = open(&key, iv, encrypted, &aad);
    key.fill(0);
    let mut opened = opened?;
    let decompressed = decompress_index_payload(&opened);
    opened.fill(0);
    let mut json = decompressed?;
    if let Err(error) = serde_json::from_slice::<serde_json::Value>(&json) {
        json.fill(0);
        return Err(format!("decrypted index is not valid JSON: {error}"));
    }
    Ok(json)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compression_keeps_raw_legacy_json_when_it_does_not_shrink() {
        let raw = br#"{"a":1}"#;
        assert_eq!(compress_index_payload(raw).unwrap(), raw);
        assert_eq!(decompress_index_payload(raw).unwrap(), raw);
    }
    #[test]
    fn compression_uses_tvlz1_and_round_trips_large_json() {
        let raw = format!(r#"{{"data":"{}"}}"#, "x".repeat(32_000));
        let compressed = compress_index_payload(raw.as_bytes()).unwrap();
        assert!(compressed.starts_with(COMPRESSED_MAGIC));
        assert_eq!(
            decompress_index_payload(&compressed).unwrap(),
            raw.as_bytes()
        );
    }
    fn seal_legacy_raw_payload(master_key: &[u8], plain: &[u8]) -> Vec<u8> {
        let salt = [0x31; SALT_SIZE];
        let iv = [0x72; IV_SIZE];
        let mut aad = Vec::with_capacity(INDEX_MAGIC.len() + SALT_SIZE);
        aad.extend_from_slice(INDEX_MAGIC);
        aad.extend_from_slice(&salt);
        let mut key = derive_index_key(master_key, &salt).unwrap();
        let encrypted = seal(&key, &iv, plain, &aad).unwrap();
        key.fill(0);

        let mut payload =
            Vec::with_capacity(INDEX_MAGIC.len() + SALT_SIZE + IV_SIZE + encrypted.len());
        payload.extend_from_slice(INDEX_MAGIC);
        payload.extend_from_slice(&salt);
        payload.extend_from_slice(&iv);
        payload.extend_from_slice(&encrypted);
        payload
    }

    #[test]
    fn decrypts_legacy_tvlt1_payloads_with_raw_json_plaintext() {
        let master_key = [0x5a; KEY_SIZE];
        let legacy_json = br#"{"legacy":true,"nodes":[]}"#;
        let payload = seal_legacy_raw_payload(&master_key, legacy_json);

        assert_eq!(
            decrypt_index_payload(&master_key, &payload).unwrap(),
            legacy_json
        );
    }

    #[test]
    fn rejects_authenticated_index_payloads_that_are_not_json() {
        let master_key = [0x5a; KEY_SIZE];
        let payload = seal_legacy_raw_payload(&master_key, b"not-json");

        let error = decrypt_index_payload(&master_key, &payload).unwrap_err();
        assert!(error.contains("decrypted index is not valid JSON"));
    }

    #[test]
    fn rejects_unsupported_tvlz1_versions() {
        let payload = [COMPRESSED_MAGIC.as_slice(), &[2]].concat();
        let error = decompress_index_payload(&payload).unwrap_err();
        assert!(error.contains("unsupported TVLZ1 version"));
    }

    #[test]
    fn decompression_enforces_the_64_mib_limit() {
        let raw = vec![b'x'; MAX_DECOMPRESSED_INDEX_BYTES + 1];
        let compressed = compress_index_payload(&raw).unwrap();
        assert!(decompress_index_payload(&compressed).is_err());
    }
}
