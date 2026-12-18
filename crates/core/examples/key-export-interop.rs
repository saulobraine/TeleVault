use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{env, fs, process};

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 6 {
        eprintln!(
            "usage: cargo run -p televault-core --example key-export-interop -- <rust-plain-out> <rust-encrypted-out> <ts-plain-in> <ts-encrypted-in> <password>"
        );
        process::exit(2);
    }
    let fixture: Value = serde_json::from_str(include_str!("../../../shared/interop-fixture.json"))
        .expect("shared fixture is valid");
    let master_key = STANDARD
        .decode(fixture["constants"]["masterKeyB64"].as_str().unwrap())
        .expect("master key base64");
    let vault = json!({
        "v": 1,
        "salt": fixture["scrypt"]["saltB64"],
        "scryptParams": { "N": 32768, "r": 8, "p": 1 },
        "keyCheck": fixture["keyCheck"],
        "updatedAt": 1700000000000u64
    });
    let plain = televault_core::key_export::export_vault_key_payload(&master_key, &vault, None)
        .expect("Rust exports plain TVKEY1");
    fs::write(&args[1], plain).expect("writes Rust plain export");
    let password = &args[5];
    let encrypted =
        televault_core::key_export::export_vault_key_payload(&master_key, &vault, Some(password))
            .expect("Rust exports encrypted TVKEY1");
    fs::write(&args[2], encrypted).expect("writes Rust encrypted export");

    let ts_plain = fs::read(&args[3]).expect("reads TypeScript plain TVKEY1");
    let imported_plain = televault_core::key_export::import_vault_key_payload(&ts_plain, None)
        .expect("Rust imports TypeScript plain TVKEY1");
    assert_eq!(imported_plain.master_key, master_key);
    assert_eq!(
        imported_plain.vault.as_ref().unwrap()["keyCheck"],
        vault["keyCheck"]
    );
    assert!(!imported_plain.encrypted);

    let ts_encrypted = fs::read(&args[4]).expect("reads TypeScript encrypted TVKEY1");
    let imported_encrypted =
        televault_core::key_export::import_vault_key_payload(&ts_encrypted, Some(password))
            .expect("Rust imports TypeScript encrypted TVKEY1");
    assert_eq!(imported_encrypted.master_key, master_key);
    assert_eq!(
        imported_encrypted.vault.as_ref().unwrap()["keyCheck"],
        vault["keyCheck"]
    );
    assert!(imported_encrypted.encrypted);
    println!("PASS: Rust imported TypeScript plain and encrypted TVKEY1.");
}
