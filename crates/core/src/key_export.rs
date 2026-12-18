use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use zeroize::Zeroizing;

const KEY_SIZE: usize = 32;
const IV_SIZE: usize = 12;
const TAG_SIZE: usize = 16;
const MAX_KEY_PAYLOAD_BYTES: usize = 1_048_576;
const KEYEXPORT_AAD: &[u8] = b"televault:keyexport:v1";
const DEFAULT_N: u32 = 32_768;
const DEFAULT_R: u32 = 8;
const DEFAULT_P: u32 = 1;

#[derive(Debug, Clone, PartialEq)]
pub struct ImportedVaultKey {
    pub master_key: Vec<u8>,
    pub vault: Option<Value>,
    pub encrypted: bool,
}

/// A base64-encoded master key whose allocation is zeroized on every exit path.
struct SecretString(Zeroizing<String>);

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        String::deserialize(deserializer).map(|value| Self(Zeroizing::new(value)))
    }
}

#[derive(Deserialize)]
struct EncryptedInnerPayload {
    #[serde(rename = "masterKey")]
    master_key: SecretString,
    vault: Option<Value>,
}

#[derive(Deserialize)]
struct OuterKeyPayload {
    format: Option<String>,
    encrypted: Option<bool>,
    #[serde(rename = "masterKey")]
    master_key: Option<SecretString>,
    vault: Option<Value>,
    kdf: Option<Value>,
    cipher: Option<Value>,
}

#[derive(Serialize)]
struct EncryptedInnerExport<'a> {
    #[serde(rename = "masterKey")]
    master_key: &'a str,
    vault: &'a Value,
}

#[derive(Serialize)]
struct PlainOuterExport<'a> {
    format: &'static str,
    encrypted: bool,
    #[serde(rename = "createdAt")]
    created_at: &'a str,
    #[serde(rename = "masterKey")]
    master_key: &'a str,
    vault: &'a Value,
}

fn decode_field(value: &Value, name: &str) -> Result<Vec<u8>, String> {
    let encoded = value
        .as_str()
        .ok_or_else(|| format!("{name} must be a base64 string"))?;
    STANDARD
        .decode(encoded)
        .map_err(|e| format!("{name} is invalid base64: {e}"))
}

fn scrypt_params(value: Option<&Value>) -> Result<(u32, u32, u32), String> {
    if let Some(value) = value
        && !value.is_null()
        && !value.is_object()
    {
        return Err("scryptParams must be an object".into());
    }
    let object = value.and_then(Value::as_object);
    let get = |primary: &str, alias: &str, default: u32| -> Result<u32, String> {
        let raw = object
            .and_then(|o| o.get(primary))
            .or_else(|| object.and_then(|o| o.get(alias)));
        match raw {
            None | Some(Value::Null) => Ok(default),
            Some(Value::Number(n)) => n
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| format!("scrypt {primary} must be an unsigned integer")),
            _ => Err(format!("scrypt {primary} must be an unsigned integer")),
        }
    };
    let n = get("N", "cost", DEFAULT_N)?;
    let r = get("r", "blockSize", DEFAULT_R)?;
    let p = get("p", "parallelization", DEFAULT_P)?;
    if !n.is_power_of_two()
        || !(1024..=65536).contains(&n)
        || !(1..=8).contains(&r)
        || !(1..=4).contains(&p)
    {
        return Err("scrypt parameters are outside the supported policy".into());
    }
    Ok((n, r, p))
}

fn sanitize_vault(value: &Value) -> Result<Value, String> {
    let object = value
        .as_object()
        .ok_or("vault metadata must be an object")?;
    if object.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("unsupported vault metadata version".into());
    }
    let salt = object
        .get("salt")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("vault metadata salt is missing")?;
    let params_value = object
        .get("scryptParams")
        .filter(|value| value.is_object())
        .ok_or("vault metadata scryptParams is missing or invalid")?;
    let (n, r, p) = scrypt_params(Some(params_value))?;
    let key_check = object
        .get("keyCheck")
        .and_then(Value::as_object)
        .ok_or("vault metadata keyCheck is missing")?;
    if key_check.get("v").is_some_and(|v| v.as_u64() != Some(1)) {
        return Err("unsupported keyCheck version".into());
    }
    let field = |name: &str| -> Result<&str, String> {
        key_check
            .get(name)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("vault metadata keyCheck.{name} is missing"))
    };
    let mut output = json!({
        "v": 1,
        "salt": salt,
        "scryptParams": { "N": n, "r": r, "p": p },
        "keyCheck": { "v": 1, "iv": field("iv")?, "tag": field("tag")?, "ct": field("ct")? }
    });
    if let Some(updated_at) = object.get("updatedAt") {
        output["updatedAt"] = updated_at.clone();
    }
    Ok(output)
}

fn seal(key: &[u8], iv: &[u8], plain: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    cipher
        .encrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: plain,
                aad: KEYEXPORT_AAD,
            },
        )
        .map_err(|e| format!("TVKEY1 encryption failed: {e}"))
}
fn open(key: &[u8], iv: &[u8], encrypted: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    cipher
        .decrypt(
            Nonce::from_slice(iv),
            Payload {
                msg: encrypted,
                aad: KEYEXPORT_AAD,
            },
        )
        .map_err(|_| "incorrect export password or corrupted key file".to_owned())
}
fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}
fn created_at() -> Result<String, String> {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|e| e.to_string())
}
fn verify_imported(master_key: &[u8], vault: Option<&Value>) -> Result<(), String> {
    if master_key.len() != KEY_SIZE {
        return Err(format!("masterKey must be exactly {KEY_SIZE} bytes"));
    }
    if let Some(vault) = vault {
        let check = &vault["keyCheck"];
        if !check.is_null() && !crate::crypto::verify_key_check(master_key, check)? {
            return Err("imported key does not match vault keyCheck".into());
        }
    }
    Ok(())
}

pub fn export_vault_key_payload(
    master_key: &[u8],
    vault_meta: &Value,
    export_password: Option<&str>,
) -> Result<String, String> {
    if master_key.len() != KEY_SIZE {
        return Err("masterKey must be exactly 32 bytes".into());
    }
    let vault = sanitize_vault(vault_meta)?;
    let created_at = created_at()?;
    if let Some(password) = export_password.filter(|p| !p.is_empty()) {
        let salt = random_bytes::<32>();
        let iv = random_bytes::<IV_SIZE>();
        let (n, r, p) = (DEFAULT_N, DEFAULT_R, DEFAULT_P);
        let transport_key = Zeroizing::new(crate::crypto::derive_master_key(
            password.as_bytes(),
            &salt,
            n,
            r,
            p,
        )?);
        let encoded_master_key = Zeroizing::new(STANDARD.encode(master_key));
        let inner = Zeroizing::new(
            serde_json::to_vec(&EncryptedInnerExport {
                master_key: encoded_master_key.as_str(),
                vault: &vault,
            })
            .map_err(|e| e.to_string())?,
        );
        let encrypted = seal(transport_key.as_slice(), &iv, inner.as_slice())?;
        if encrypted.len() < TAG_SIZE {
            return Err("invalid encrypted TVKEY1 payload".into());
        }
        let split = encrypted.len() - TAG_SIZE;
        let outer = json!({
            "format": "TVKEY1",
            "encrypted": true,
            "createdAt": created_at,
            "kdf": { "salt": STANDARD.encode(salt), "scryptParams": { "N": n, "r": r, "p": p } },
            "cipher": {
                "iv": STANDARD.encode(iv),
                "tag": STANDARD.encode(&encrypted[split..]),
                "ct": STANDARD.encode(&encrypted[..split])
            }
        });
        return serde_json::to_string_pretty(&outer).map_err(|e| e.to_string());
    }
    let encoded_master_key = Zeroizing::new(STANDARD.encode(master_key));
    let outer = PlainOuterExport {
        format: "TVKEY1",
        encrypted: false,
        created_at: &created_at,
        master_key: encoded_master_key.as_str(),
        vault: &vault,
    };
    serde_json::to_string_pretty(&outer).map_err(|e| e.to_string())
}

pub fn import_vault_key_payload(
    raw: &[u8],
    export_password: Option<&str>,
) -> Result<ImportedVaultKey, String> {
    if raw.len() > MAX_KEY_PAYLOAD_BYTES {
        return Err("key file exceeds the 1 MiB limit".into());
    }
    let text = std::str::from_utf8(raw).map_err(|e| format!("key file is not UTF-8: {e}"))?;
    let outer: OuterKeyPayload =
        serde_json::from_str(text).map_err(|_| "invalid key file JSON".to_owned())?;
    if outer.format.as_deref() != Some("TVKEY1") {
        return Err("invalid key file format (expected TVKEY1)".into());
    }
    let encrypted = outer
        .encrypted
        .ok_or("key file encrypted field is missing or invalid")?;
    let (mut master_key, vault) = if encrypted {
        let password = export_password
            .filter(|p| !p.is_empty())
            .ok_or("EXPORT_PASSWORD_REQUIRED: this key file is password protected")?;
        let kdf = outer
            .kdf
            .as_ref()
            .and_then(Value::as_object)
            .ok_or("encrypted key file is missing kdf")?;
        let cipher = outer
            .cipher
            .as_ref()
            .and_then(Value::as_object)
            .ok_or("encrypted key file is missing cipher")?;
        let salt = decode_field(kdf.get("salt").ok_or("kdf.salt is missing")?, "kdf.salt")?;
        if salt.len() < 16 {
            return Err("kdf salt must be at least 16 bytes".into());
        }
        let (n, r, p) = scrypt_params(kdf.get("scryptParams"))?;
        let iv = decode_field(cipher.get("iv").ok_or("cipher.iv is missing")?, "cipher.iv")?;
        let tag = decode_field(
            cipher.get("tag").ok_or("cipher.tag is missing")?,
            "cipher.tag",
        )?;
        let ct = decode_field(cipher.get("ct").ok_or("cipher.ct is missing")?, "cipher.ct")?;
        if iv.len() != IV_SIZE || tag.len() != TAG_SIZE {
            return Err("invalid cryptographic parameters in key file".into());
        }
        let transport_key = Zeroizing::new(crate::crypto::derive_master_key(
            password.as_bytes(),
            &salt,
            n,
            r,
            p,
        )?);
        let mut combined = ct;
        combined.extend_from_slice(&tag);
        let plain = Zeroizing::new(open(transport_key.as_slice(), &iv, &combined)?);
        let inner = serde_json::from_slice::<EncryptedInnerPayload>(plain.as_slice())
            .map_err(|_| "invalid inner TVKEY1 payload".to_owned())?;
        if inner.master_key.0.is_empty() {
            return Err("inner TVKEY1 masterKey is missing".into());
        }
        let mut master = STANDARD
            .decode(inner.master_key.0.as_bytes())
            .map_err(|e| format!("invalid inner masterKey: {e}"))?;
        let vault_result = match inner.vault.as_ref() {
            None => Ok(None),
            Some(v) if v.is_null() => Ok(None),
            Some(v) => sanitize_vault(v).map(Some),
        };
        let vault = match vault_result {
            Ok(vault) => vault,
            Err(error) => {
                master.fill(0);
                return Err(error);
            }
        };
        (master, vault)
    } else {
        let key = outer
            .master_key
            .as_ref()
            .map(|secret| secret.0.as_str())
            .filter(|s| !s.is_empty())
            .ok_or("TVKEY1 masterKey is missing")?;
        let mut master = STANDARD
            .decode(key)
            .map_err(|e| format!("invalid masterKey: {e}"))?;
        let vault_result = match outer.vault.as_ref() {
            None => Ok(None),
            Some(v) if v.is_null() => Ok(None),
            Some(v) => sanitize_vault(v).map(Some),
        };
        let vault = match vault_result {
            Ok(vault) => vault,
            Err(error) => {
                master.fill(0);
                return Err(error);
            }
        };
        (master, vault)
    };
    if let Err(error) = verify_imported(&master_key, vault.as_ref()) {
        master_key.fill(0);
        return Err(error);
    }
    Ok(ImportedVaultKey {
        master_key,
        vault,
        encrypted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::create_key_check;

    fn fixture_vault(key: &[u8]) -> Value {
        json!({
            "v": 1,
            "salt": STANDARD.encode([3u8; 32]),
            "scryptParams": { "N": 32768, "r": 8, "p": 1, "ignored": true },
            "keyCheck": create_key_check(key).unwrap(),
            "updatedAt": 123,
            "ignored": "removed"
        })
    }

    #[test]
    fn encrypted_inner_payload_deserializes_master_key_into_zeroizing_string() {
        let payload = serde_json::json!({
            "masterKey": STANDARD.encode([0x5au8; KEY_SIZE]),
            "vault": { "v": 1 }
        });
        let encoded = serde_json::to_vec(&payload).unwrap();
        let parsed: EncryptedInnerPayload = serde_json::from_slice(&encoded).unwrap();

        assert_eq!(
            STANDARD.decode(parsed.master_key.0.as_str()).unwrap(),
            [0x5au8; KEY_SIZE]
        );
        assert_eq!(parsed.vault.unwrap()["v"], 1);
    }

    #[test]
    fn outer_tvkey1_payload_deserializes_plain_master_key_into_zeroizing_string() {
        let payload = serde_json::json!({
            "format": "TVKEY1",
            "encrypted": false,
            "masterKey": STANDARD.encode([0x3cu8; KEY_SIZE]),
            "vault": null
        });
        let encoded = serde_json::to_vec(&payload).unwrap();
        let parsed: OuterKeyPayload = serde_json::from_slice(&encoded).unwrap();

        assert_eq!(
            STANDARD
                .decode(parsed.master_key.unwrap().0.as_bytes())
                .unwrap(),
            [0x3cu8; KEY_SIZE]
        );
    }

    #[test]
    fn plain_tvkey1_round_trip_sanitizes_vault_metadata() {
        let master = [7u8; 32];
        let raw = export_vault_key_payload(&master, &fixture_vault(&master), None).unwrap();
        let imported = import_vault_key_payload(raw.as_bytes(), None).unwrap();
        assert_eq!(imported.master_key, master);
        assert!(!imported.encrypted);
        assert_eq!(imported.vault.as_ref().unwrap()["ignored"], Value::Null);
        assert_eq!(imported.vault.as_ref().unwrap()["updatedAt"], 123);
    }

    #[test]
    fn encrypted_tvkey1_round_trip_and_password_errors() {
        let master = [9u8; 32];
        let raw =
            export_vault_key_payload(&master, &fixture_vault(&master), Some("export password"))
                .unwrap();
        assert!(
            import_vault_key_payload(raw.as_bytes(), None)
                .unwrap_err()
                .contains("EXPORT_PASSWORD_REQUIRED")
        );
        assert!(import_vault_key_payload(raw.as_bytes(), Some("wrong password")).is_err());
        let imported = import_vault_key_payload(raw.as_bytes(), Some("export password")).unwrap();
        assert_eq!(imported.master_key, master);
        assert!(imported.encrypted);
    }

    #[test]
    fn rejects_non_object_vault_scrypt_parameters() {
        let master = [13u8; 32];
        let mut vault = fixture_vault(&master);
        vault["scryptParams"] = Value::String("32768".into());
        assert!(export_vault_key_payload(&master, &vault, None).is_err());
    }

    #[test]
    fn rejects_key_payload_tampering_wrong_keycheck_and_oversized_input() {
        let master = [11u8; 32];
        let raw = export_vault_key_payload(&master, &fixture_vault(&master), Some("pw")).unwrap();
        let mut outer: Value = serde_json::from_str(&raw).unwrap();
        let mut ct = STANDARD
            .decode(outer["cipher"]["ct"].as_str().unwrap())
            .unwrap();
        ct[0] ^= 1;
        outer["cipher"]["ct"] = Value::String(STANDARD.encode(ct));
        let tampered = serde_json::to_vec(&outer).unwrap();
        assert!(import_vault_key_payload(&tampered, Some("pw")).is_err());
        assert!(import_vault_key_payload(&vec![b' '; MAX_KEY_PAYLOAD_BYTES + 1], None).is_err());
    }
}
