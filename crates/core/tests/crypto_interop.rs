use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use televault_core::crypto::{
    BlockAad, decrypt_block, derive_master_key, unwrap_file_key, verify_key_check,
};

fn fixture() -> Value {
    let raw = include_str!("../../../shared/interop-fixture.json");
    serde_json::from_str(raw).expect("shared interop fixture is valid JSON")
}

fn bytes(value: &Value) -> Vec<u8> {
    STANDARD
        .decode(value.as_str().expect("base64 field"))
        .expect("valid base64")
}

#[test]
fn derives_the_same_master_key_as_desktop_and_android() {
    let data = fixture();
    let scrypt = &data["scrypt"];
    let actual = derive_master_key(
        scrypt["password"].as_str().unwrap().as_bytes(),
        &bytes(&scrypt["saltB64"]),
        scrypt["N"].as_u64().unwrap() as u32,
        scrypt["r"].as_u64().unwrap() as u32,
        scrypt["p"].as_u64().unwrap() as u32,
    )
    .expect("scrypt derivation succeeds");
    assert_eq!(actual, bytes(&scrypt["derivedKeyB64"]));
}

#[test]
fn verifies_key_check_and_unwraps_file_key() {
    let data = fixture();
    let master_key = bytes(&data["constants"]["masterKeyB64"]);
    assert!(verify_key_check(&master_key, &data["keyCheck"]).expect("key check parses"));
    let file_id = data["constants"]["fileId"].as_str().unwrap();
    let unwrapped = unwrap_file_key(&master_key, &data["wrappedFileKey"], file_id)
        .expect("file key unwrap succeeds");
    assert_eq!(unwrapped, bytes(&data["constants"]["fileKeyB64"]));
}

#[test]
fn decrypts_desktop_known_answer_block() {
    let data = fixture();
    let file_key = bytes(&data["constants"]["fileKeyB64"]);
    let aad = BlockAad {
        file_id: data["constants"]["fileId"].as_str().unwrap().to_owned(),
        part_index: data["constants"]["partIndex"].as_u64().unwrap() as u32,
        block_index: data["constants"]["blockIndex"].as_u64().unwrap() as u32,
        plain_len: bytes(&data["constants"]["plainBlockB64"]).len() as u32,
    };
    let plain = decrypt_block(&file_key, &bytes(&data["block"]["encB64"]), &aad)
        .expect("block decrypt succeeds");
    assert_eq!(plain, bytes(&data["constants"]["plainBlockB64"]));
}
#[test]
fn rejects_wrong_file_id_and_tampered_block() {
    let data = fixture();
    let master = bytes(&data["constants"]["masterKeyB64"]);
    assert!(unwrap_file_key(&master, &data["wrappedFileKey"], "another-file-id").is_err());
    let file_key = bytes(&data["constants"]["fileKeyB64"]);
    let aad = BlockAad {
        file_id: data["constants"]["fileId"].as_str().unwrap().to_owned(),
        part_index: data["constants"]["partIndex"].as_u64().unwrap() as u32,
        block_index: data["constants"]["blockIndex"].as_u64().unwrap() as u32,
        plain_len: bytes(&data["constants"]["plainBlockB64"]).len() as u32,
    };
    let mut encrypted = bytes(&data["block"]["encB64"]);
    encrypted[12] ^= 0x01;
    assert!(decrypt_block(&file_key, &encrypted, &aad).is_err());
}

#[test]
fn rejects_invalid_scrypt_inputs_and_wrong_key_check() {
    assert!(derive_master_key(b"", &[0; 32], 32768, 8, 1).is_err());
    assert!(derive_master_key(b"password", &[0; 8], 32768, 8, 1).is_err());
    let data = fixture();
    assert!(!verify_key_check(&[0u8; 32], &data["keyCheck"]).unwrap());
}
#[test]
fn block_authentication_binds_all_aad_fields() {
    let data = fixture();
    let file_key = bytes(&data["constants"]["fileKeyB64"]);
    let encrypted = bytes(&data["block"]["encB64"]);
    let base = BlockAad {
        file_id: data["constants"]["fileId"].as_str().unwrap().to_owned(),
        part_index: data["constants"]["partIndex"].as_u64().unwrap() as u32,
        block_index: data["constants"]["blockIndex"].as_u64().unwrap() as u32,
        plain_len: bytes(&data["constants"]["plainBlockB64"]).len() as u32,
    };
    let mut wrong_part = base.clone();
    wrong_part.part_index += 1;
    assert!(decrypt_block(&file_key, &encrypted, &wrong_part).is_err());
    let mut wrong_block = base.clone();
    wrong_block.block_index += 1;
    assert!(decrypt_block(&file_key, &encrypted, &wrong_block).is_err());
    let mut wrong_len = base;
    wrong_len.plain_len += 1;
    assert!(decrypt_block(&file_key, &encrypted, &wrong_len).is_err());
}
#[test]
fn rust_generated_envelopes_and_blocks_round_trip() {
    use televault_core::crypto::{
        create_key_check, encrypt_block, generate_file_key, wrap_file_key,
    };
    let data = fixture();
    let master = bytes(&data["constants"]["masterKeyB64"]);
    let file_id = data["constants"]["fileId"].as_str().unwrap();
    let file_key = generate_file_key();
    assert_eq!(file_key.len(), 32);
    let wrapped = wrap_file_key(&master, &file_key, file_id).unwrap();
    assert_eq!(
        unwrap_file_key(&master, &wrapped, file_id).unwrap(),
        file_key
    );

    let check = create_key_check(&master).unwrap();
    assert!(verify_key_check(&master, &check).unwrap());

    let plain = bytes(&data["constants"]["plainBlockB64"]);
    let aad = BlockAad {
        file_id: file_id.to_owned(),
        part_index: 0,
        block_index: 4,
        plain_len: plain.len() as u32,
    };
    let encrypted = encrypt_block(&file_key, &plain, &aad).unwrap();
    assert_eq!(decrypt_block(&file_key, &encrypted, &aad).unwrap(), plain);
    assert_ne!(encrypted, encrypt_block(&file_key, &plain, &aad).unwrap());
}
#[test]
fn rejects_scrypt_parameters_outside_desktop_policy() {
    assert!(derive_master_key(b"password", &[0; 32], 131072, 8, 1).is_err());
    assert!(derive_master_key(b"password", &[0; 32], 32768, 9, 1).is_err());
    assert!(derive_master_key(b"password", &[0; 32], 32768, 8, 5).is_err());
}

#[test]
fn rejects_block_plaintext_length_mismatch_before_encryption() {
    use televault_core::crypto::encrypt_block;
    let meta = BlockAad {
        file_id: "file".into(),
        part_index: 0,
        block_index: 0,
        plain_len: 2,
    };
    assert!(encrypt_block(&[7u8; 32], b"one", &meta).is_err());
}
#[test]
fn decrypts_desktop_tvlt1_index_fixture() {
    let data = fixture();
    let master_key = bytes(&data["constants"]["masterKeyB64"]);
    let payload = bytes(&data["index"]["payloadB64"]);
    assert!(televault_core::index_crypto::is_encrypted_index_payload(
        &payload
    ));
    let plain = televault_core::index_crypto::decrypt_index_payload(&master_key, &payload)
        .expect("Rust must open the shared desktop/Android TVLT1 fixture");
    let actual: Value = serde_json::from_slice(&plain).expect("decrypted JSON parses");
    assert_eq!(actual, data["index"]["json"]);
}

#[test]
fn tvlt1_index_round_trip_and_authentication() {
    use televault_core::index_crypto::{decrypt_index_payload, encrypt_index_payload};
    let data = fixture();
    let master_key = bytes(&data["constants"]["masterKeyB64"]);
    let json = serde_json::to_vec(&data["index"]["json"]).unwrap();
    let encrypted = encrypt_index_payload(&master_key, &json).unwrap();
    assert!(televault_core::index_crypto::is_encrypted_index_payload(
        &encrypted
    ));
    assert_eq!(
        decrypt_index_payload(&master_key, &encrypted).unwrap(),
        json
    );
    assert!(decrypt_index_payload(&[0u8; 32], &encrypted).is_err());
    let mut tampered = encrypted;
    tampered[10] ^= 1;
    assert!(decrypt_index_payload(&master_key, &tampered).is_err());
}
