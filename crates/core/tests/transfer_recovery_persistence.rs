use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use televault_core::{TransferCheckpointStore, TransferDirection, TransferQueue, TransferStatus};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn temp_path() -> PathBuf {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "televault-recovery-{}-{id}.journal",
        std::process::id()
    ))
}

#[test]
fn crash_restore_requires_authoritative_offset_before_requeue() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload").unwrap();
    queue.update_progress("upload", 70).unwrap();
    store.save(&queue).unwrap();
    drop(store);

    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut restored = store.load().unwrap().unwrap();
    assert_eq!(
        restored.get("upload").unwrap().status,
        TransferStatus::Running
    );

    let reconciled = restored.recover_running("upload", 45).unwrap();
    assert_eq!(reconciled.status, TransferStatus::Queued);
    assert_eq!(reconciled.transferred_bytes, 45);
    store.save(&restored).unwrap();

    let after_recovery = store.load().unwrap().unwrap();
    let record = after_recovery.get("upload").unwrap();
    assert_eq!(record.status, TransferStatus::Queued);
    assert_eq!(record.transferred_bytes, 45);
    assert_eq!(record.attempts, 1);

    drop(store);
    fs::remove_file(path).unwrap();
}
