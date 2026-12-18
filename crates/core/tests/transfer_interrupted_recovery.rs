use televault_core::{TransferCheckpointStore, TransferDirection, TransferQueue, TransferStatus};

#[test]
fn interrupted_running_and_paused_transfers_become_failed_without_advancing_progress() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("running", TransferDirection::Upload, 100)
        .unwrap();
    queue
        .enqueue("paused", TransferDirection::Download, 200)
        .unwrap();
    queue
        .enqueue("queued", TransferDirection::Upload, 300)
        .unwrap();

    queue.start("running").unwrap();
    queue.update_progress("running", 40).unwrap();
    queue.start("paused").unwrap();
    queue.update_progress("paused", 80).unwrap();
    queue.pause("paused").unwrap();

    let recovered = queue.recover_interrupted();

    assert_eq!(recovered.len(), 2);
    assert_eq!(queue.get("running").unwrap().status, TransferStatus::Failed);
    assert_eq!(queue.get("running").unwrap().transferred_bytes, 0);
    assert_eq!(queue.get("paused").unwrap().status, TransferStatus::Failed);
    assert_eq!(queue.get("paused").unwrap().transferred_bytes, 0);
    assert_eq!(queue.get("queued").unwrap().status, TransferStatus::Queued);
}

#[test]
fn interrupted_recovery_is_idempotent_and_failed_transfers_can_be_reconciled_later() {
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload").unwrap();
    queue.update_progress("upload", 60).unwrap();

    assert_eq!(queue.recover_interrupted().len(), 1);
    assert!(queue.recover_interrupted().is_empty());
    assert_eq!(
        queue.retry("upload").unwrap().status,
        TransferStatus::Queued
    );
}

#[test]
fn interrupted_transfer_can_be_requeued_only_after_authoritative_offset_reconciliation() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload").unwrap();
    queue.update_progress("upload", 70).unwrap();

    queue.recover_interrupted();
    let recovered = queue.recover_running("upload", 45).unwrap();

    assert_eq!(recovered.status, TransferStatus::Queued);
    assert_eq!(recovered.transferred_bytes, 45);
}

#[test]
fn interrupted_recovery_can_be_persisted_and_restored_without_auto_resuming() {
    let directory = tempfile::tempdir().unwrap();
    let store = TransferCheckpointStore::open(directory.path().join("transfers.journal")).unwrap();
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload").unwrap();
    queue.update_progress("upload", 45).unwrap();
    store.save(&queue).unwrap();

    let mut restored = store.load().unwrap().unwrap();
    assert_eq!(
        restored.get("upload").unwrap().status,
        TransferStatus::Running
    );
    assert_eq!(restored.recover_interrupted().len(), 1);
    store.save(&restored).unwrap();

    let after_recovery = store.load().unwrap().unwrap();
    assert_eq!(
        after_recovery.get("upload").unwrap().status,
        TransferStatus::Failed
    );
    assert_eq!(after_recovery.get("upload").unwrap().transferred_bytes, 0);
}
