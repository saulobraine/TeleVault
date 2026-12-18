use televault_core::{TransferDirection, TransferQueue, TransferStatus};

#[test]
fn enqueue_creates_a_queued_transfer_and_rejects_duplicate_ids() {
    let mut queue = TransferQueue::new(3);
    let transfer = queue
        .enqueue("upload-1", TransferDirection::Upload, 100)
        .unwrap();

    assert_eq!(transfer.status, TransferStatus::Queued);
    assert_eq!(transfer.transferred_bytes, 0);
    assert_eq!(
        queue
            .enqueue("upload-1", TransferDirection::Upload, 100)
            .unwrap_err()
            .code
            .to_string(),
        "TRANSFER_CONFLICT"
    );
}

#[test]
fn start_next_dispatches_transfers_in_enqueue_order() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("z-first", TransferDirection::Upload, 100)
        .unwrap();
    queue
        .enqueue("a-second", TransferDirection::Download, 100)
        .unwrap();

    assert_eq!(queue.next_queued().unwrap().id, "z-first");
    assert_eq!(queue.start_next().unwrap().unwrap().id, "z-first");
    assert_eq!(queue.start_next().unwrap().unwrap().id, "a-second");
    assert!(queue.start_next().unwrap().is_none());
}

#[test]
fn start_available_respects_concurrency_limit_and_fifo_order() {
    let mut queue = TransferQueue::new(3);
    for id in ["first", "second", "third", "fourth"] {
        queue.enqueue(id, TransferDirection::Upload, 100).unwrap();
    }

    let started = queue.start_available(2).unwrap();
    assert_eq!(
        started
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        ["first", "second"]
    );
    assert_eq!(queue.start_available(2).unwrap().len(), 0);

    queue.complete("first").unwrap_err();
    queue.update_progress("first", 100).unwrap();
    queue.complete("first").unwrap();
    let next = queue.start_available(2).unwrap();
    assert_eq!(
        next.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(),
        ["third"]
    );
}

#[test]
fn paused_transfers_keep_their_worker_slot_until_resumed_or_cancelled() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("active", TransferDirection::Upload, 100)
        .unwrap();
    queue
        .enqueue("waiting", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("active").unwrap();
    queue.pause("active").unwrap();

    assert!(queue.start_available(1).unwrap().is_empty());
    queue.cancel("active").unwrap();
    assert_eq!(queue.start_available(1).unwrap()[0].id, "waiting");
}

#[test]
fn progress_is_monotonic_and_cannot_exceed_total_bytes() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("download-1", TransferDirection::Download, 100)
        .unwrap();
    queue.start("download-1").unwrap();
    queue.update_progress("download-1", 60).unwrap();

    assert_eq!(
        queue
            .update_progress("download-1", 50)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_TRANSFER_STATE"
    );
    assert_eq!(
        queue
            .update_progress("download-1", 101)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_TRANSFER_STATE"
    );
    assert_eq!(queue.get("download-1").unwrap().transferred_bytes, 60);
}

#[test]
fn completion_requires_all_bytes_to_be_transferred() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload-2", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload-2").unwrap();

    assert_eq!(
        queue.complete("upload-2").unwrap_err().code.to_string(),
        "INVALID_TRANSFER_STATE"
    );
    queue.update_progress("upload-2", 100).unwrap();
    assert_eq!(
        queue.complete("upload-2").unwrap().status,
        TransferStatus::Completed
    );
}

#[test]
fn failed_transfer_can_be_retried_only_within_attempt_limit() {
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload-3", TransferDirection::Upload, 100)
        .unwrap();
    queue.start("upload-3").unwrap();
    queue.update_progress("upload-3", 40).unwrap();
    queue.fail("upload-3").unwrap();
    let retried = queue.retry("upload-3").unwrap();
    assert_eq!(retried.status, TransferStatus::Queued);
    assert_eq!(retried.transferred_bytes, 40);
    queue.start("upload-3").unwrap();
    queue.fail("upload-3").unwrap();

    assert_eq!(
        queue.retry("upload-3").unwrap_err().code.to_string(),
        "RETRY_EXHAUSTED"
    );
}

#[test]
fn cancellation_is_terminal_and_cannot_be_retried() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload-4", TransferDirection::Upload, 100)
        .unwrap();
    assert_eq!(
        queue.cancel("upload-4").unwrap().status,
        TransferStatus::Cancelled
    );
    assert_eq!(
        queue.retry("upload-4").unwrap_err().code.to_string(),
        "INVALID_TRANSFER_STATE"
    );
}

#[test]
fn pause_and_resume_preserve_progress() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("download-2", TransferDirection::Download, 100)
        .unwrap();
    queue.start("download-2").unwrap();
    queue.update_progress("download-2", 40).unwrap();
    queue.pause("download-2").unwrap();
    assert_eq!(
        queue.get("download-2").unwrap().status,
        TransferStatus::Paused
    );
    queue.resume("download-2").unwrap();
    assert_eq!(queue.get("download-2").unwrap().transferred_bytes, 40);
    assert_eq!(
        queue.get("download-2").unwrap().status,
        TransferStatus::Running
    );
}
