use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::{env, fs, process};

fn main() {
    let args: Vec<String> = env::args().collect();
    let output = args.get(1).cloned().unwrap_or_else(|| {
        eprintln!("usage: cargo run -p televault-core --example index-interop -- <rust-raw-out> <rust-compressed-out> <ts-raw-in> <ts-compressed-in>");
        process::exit(2);
    });
    let fixture: Value = serde_json::from_str(include_str!("../../../shared/interop-fixture.json"))
        .expect("shared interop fixture is valid");
    let master_key = STANDARD
        .decode(
            fixture["constants"]["masterKeyB64"]
                .as_str()
                .expect("master key"),
        )
        .expect("master key base64");
    let json = serde_json::to_vec(&fixture["index"]["json"]).expect("index JSON serializes");
    let encrypted = televault_core::index_crypto::encrypt_index_payload(&master_key, &json)
        .expect("Rust encrypts TVLT1 index");
    fs::write(&output, encrypted).expect("writes interop payload");

    let mut large_index = fixture["index"]["json"].clone();
    large_index["padding"] = Value::String("teleVault-index-compression-interop-".repeat(4_000));
    let large_json = serde_json::to_vec(&large_index).expect("large index JSON serializes");
    let compressed = televault_core::index_crypto::encrypt_index_payload(&master_key, &large_json)
        .expect("Rust encrypts compressed TVLT1 index");
    if let Some(compressed_output) = args.get(2) {
        fs::write(compressed_output, compressed).expect("writes compressed interop payload");
    }

    if let Some(ts_raw_input) = args.get(3) {
        let ts_payload = fs::read(ts_raw_input).expect("reads TypeScript raw TVLT1 payload");
        let ts_plain =
            televault_core::index_crypto::decrypt_index_payload(&master_key, &ts_payload)
                .expect("Rust opens TypeScript raw TVLT1 payload");
        let ts_value: Value =
            serde_json::from_slice(&ts_plain).expect("TypeScript raw index JSON parses");
        assert_eq!(
            ts_value, fixture["index"]["json"],
            "Rust must open TypeScript raw TVLT1"
        );
    }
    if let Some(ts_compressed_input) = args.get(4) {
        let ts_payload =
            fs::read(ts_compressed_input).expect("reads TypeScript compressed TVLT1 payload");
        let ts_plain =
            televault_core::index_crypto::decrypt_index_payload(&master_key, &ts_payload)
                .expect("Rust opens TypeScript compressed TVLT1 payload");
        let ts_value: Value =
            serde_json::from_slice(&ts_plain).expect("TypeScript compressed index JSON parses");
        assert_eq!(
            ts_value, large_index,
            "Rust must open TypeScript compressed TVLT1"
        );
    }
    println!("Wrote Rust-generated TVLT1 payload to {output}");
}
