use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use televault_core::{TransferCheckpointStore, TransferDirection, TransferQueue, TransferStatus};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn temp_path() -> PathBuf {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "televault-checkpoint-{}-{id}.journal",
        std::process::id()
    ))
}

#[test]
fn empty_journal_has_no_recoverable_snapshot() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    assert!(store.load().unwrap().is_none());
    drop(store);
    fs::remove_file(path).unwrap();
}

#[test]
fn journal_round_trip_and_append_preserve_latest_snapshot() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    store.save(&queue).unwrap();

    queue.start("upload").unwrap();
    queue.update_progress("upload", 40).unwrap();
    store.save(&queue).unwrap();

    let restored = store.load().unwrap().unwrap();
    let record = restored.get("upload").unwrap();
    assert_eq!(record.status, TransferStatus::Running);
    assert_eq!(record.transferred_bytes, 40);

    drop(store);
    fs::remove_file(path).unwrap();
}

#[test]
fn journal_ignores_incomplete_tail_and_recovers_last_durable_snapshot() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("download", TransferDirection::Download, 80)
        .unwrap();
    store.save(&queue).unwrap();
    drop(store);

    let mut file = OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(&[b'T', b'V', b'C', b'P', 1, 0]).unwrap();
    file.sync_all().unwrap();
    drop(file);

    let store = TransferCheckpointStore::open(&path).unwrap();
    let restored = store.load().unwrap().unwrap();
    assert_eq!(restored.get("download").unwrap().transferred_bytes, 0);

    let mut updated = restored;
    updated.start("download").unwrap();
    updated.update_progress("download", 20).unwrap();
    store.save(&updated).unwrap();
    assert_eq!(
        store
            .load()
            .unwrap()
            .unwrap()
            .get("download")
            .unwrap()
            .transferred_bytes,
        20
    );

    drop(store);
    fs::remove_file(path).unwrap();
}

#[test]
fn journal_rejects_corruption_in_a_complete_record() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("item", TransferDirection::Upload, 10)
        .unwrap();
    store.save(&queue).unwrap();
    drop(store);

    let mut bytes = fs::read(&path).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x40;
    fs::write(&path, bytes).unwrap();

    let store = TransferCheckpointStore::open(&path).unwrap();
    assert!(store.load().is_err());

    drop(store);
    fs::remove_file(path).unwrap();
}
