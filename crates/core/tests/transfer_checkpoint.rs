use televault_core::{TransferDirection, TransferQueue, TransferQueueSnapshot, TransferStatus};

#[test]
fn snapshot_round_trip_preserves_fifo_state_and_progress() {
    let mut queue = TransferQueue::new(4);
    queue
        .enqueue("upload-b", TransferDirection::Upload, 200)
        .unwrap();
    queue
        .enqueue("download-a", TransferDirection::Download, 100)
        .unwrap();
    queue.start("upload-b").unwrap();
    queue.update_progress("upload-b", 80).unwrap();
    queue.pause("upload-b").unwrap();
    queue.start("download-a").unwrap();
    queue.update_progress("download-a", 25).unwrap();
    queue.fail("download-a").unwrap();

    let encoded = queue.to_json().unwrap();
    let mut restored = TransferQueue::from_json(&encoded).unwrap();

    assert_eq!(
        restored.get("upload-b").unwrap().status,
        TransferStatus::Paused
    );
    assert_eq!(restored.get("upload-b").unwrap().transferred_bytes, 80);
    assert_eq!(
        restored.get("download-a").unwrap().status,
        TransferStatus::Failed
    );
    assert_eq!(restored.get("download-a").unwrap().transferred_bytes, 25);
    assert_eq!(
        restored.retry("download-a").unwrap().status,
        TransferStatus::Queued
    );
    assert_eq!(restored.start_next().unwrap().unwrap().id, "download-a");
}

#[test]
fn snapshot_rejects_unknown_schema_versions() {
    let snapshot = TransferQueue::new(3).to_snapshot();
    let mut value = serde_json::to_value(snapshot).unwrap();
    value["schemaVersion"] = serde_json::json!(99);

    assert_eq!(
        TransferQueue::from_json(&value.to_string())
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_rejects_duplicate_ids_and_sequences() {
    let mut queue = TransferQueue::new(3);
    queue.enqueue("one", TransferDirection::Upload, 10).unwrap();
    queue.enqueue("two", TransferDirection::Upload, 10).unwrap();
    let mut snapshot = queue.to_snapshot();
    snapshot.records[1].id = snapshot.records[0].id.clone();

    assert_eq!(
        TransferQueue::from_snapshot(snapshot)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_rejects_impossible_transfer_states() {
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("done", TransferDirection::Download, 10)
        .unwrap();
    let mut snapshot = queue.to_snapshot();
    snapshot.records[0].status = TransferStatus::Completed;

    assert_eq!(
        TransferQueue::from_snapshot(snapshot)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_rejects_progress_above_total_and_attempts_above_limit() {
    let mut queue = TransferQueue::new(1);
    queue.enqueue("one", TransferDirection::Upload, 10).unwrap();
    let mut snapshot = queue.to_snapshot();
    snapshot.records[0].transferred_bytes = 11;

    assert_eq!(
        TransferQueue::from_snapshot(snapshot)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );

    let mut snapshot = queue.to_snapshot();
    snapshot.records[0].attempts = 2;
    assert_eq!(
        TransferQueue::from_snapshot(snapshot)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_rejects_queued_records_at_the_retry_limit() {
    let mut queue = TransferQueue::new(1);
    queue.enqueue("one", TransferDirection::Upload, 10).unwrap();
    let mut snapshot = queue.to_snapshot();
    snapshot.records[0].attempts = 1;

    assert_eq!(
        TransferQueue::from_snapshot(snapshot)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_rejects_unknown_fields() {
    let mut queue = TransferQueue::new(2);
    queue.enqueue("one", TransferDirection::Upload, 10).unwrap();
    let mut value = serde_json::to_value(queue.to_snapshot()).unwrap();
    value["unexpected"] = serde_json::json!(true);

    assert_eq!(
        TransferQueue::from_json(&value.to_string())
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_rejects_malformed_json() {
    assert_eq!(
        TransferQueue::from_json("{").unwrap_err().code.to_string(),
        "INVALID_CHECKPOINT"
    );
}

#[test]
fn snapshot_struct_is_versioned_and_exposes_only_transfer_state() {
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("safe-id", TransferDirection::Upload, 10)
        .unwrap();
    let snapshot: TransferQueueSnapshot = queue.to_snapshot();

    assert_eq!(snapshot.schema_version, 1);
    assert_eq!(snapshot.records.len(), 1);
    assert_eq!(snapshot.records[0].id, "safe-id");
}
