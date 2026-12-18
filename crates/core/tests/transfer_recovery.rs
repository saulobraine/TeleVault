use televault_core::{TransferDirection, TransferQueue, TransferStatus};

#[test]
fn recovery_reconciles_server_confirmed_offset_before_requeueing() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload").unwrap();
    queue.update_progress("upload", 70).unwrap();

    let recovered = queue.recover_running("upload", 45).unwrap();
    assert_eq!(recovered.status, TransferStatus::Queued);
    assert_eq!(recovered.transferred_bytes, 45);
    assert_eq!(recovered.attempts, 1);

    let restarted = queue.start("upload").unwrap();
    assert_eq!(restarted.status, TransferStatus::Running);
    assert_eq!(restarted.transferred_bytes, 45);
    assert_eq!(restarted.attempts, 2);
}

#[test]
fn recovery_marks_transfer_failed_when_attempt_budget_is_exhausted() {
    let mut queue = TransferQueue::new(1);
    queue
        .enqueue("download", TransferDirection::Download, 100)
        .unwrap();
    queue.start("download").unwrap();
    queue.update_progress("download", 30).unwrap();

    let recovered = queue.recover_running("download", 25).unwrap();
    assert_eq!(recovered.status, TransferStatus::Failed);
    assert_eq!(recovered.transferred_bytes, 25);
    assert_eq!(recovered.attempts, 1);
    assert_eq!(
        queue.retry("download").unwrap_err().code.to_string(),
        "RETRY_EXHAUSTED"
    );
}

#[test]
fn recovery_rejects_server_offset_beyond_transfer_size_without_mutation() {
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload").unwrap();

    assert_eq!(
        queue
            .recover_running("upload", 101)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_TRANSFER_STATE"
    );
    let record = queue.get("upload").unwrap();
    assert_eq!(record.status, TransferStatus::Running);
    assert_eq!(record.transferred_bytes, 0);
}

#[test]
fn recovery_only_accepts_running_transfers() {
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();

    assert_eq!(
        queue
            .recover_running("upload", 0)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_TRANSFER_STATE"
    );
    assert_eq!(queue.get("upload").unwrap().status, TransferStatus::Queued);
}
