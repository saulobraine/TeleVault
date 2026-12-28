use televault_core::{
    PartCheckpointTarget, TelegramUploadContext, TransferDirection, TransferProtocolContext,
    TransferQueue,
};

fn target(total_parts: u64, part_bytes: u64) -> PartCheckpointTarget {
    PartCheckpointTarget {
        file_id: "telegram-file-1".to_owned(),
        total_parts,
        part_bytes,
        content_sha256: "a".repeat(64),
        owner_id: Some("owner-1".to_owned()),
        dc_id: Some(2),
    }
}

#[test]
fn telegram_upload_context_matches_generic_transfer_without_polluting_record() {
    let mut queue = TransferQueue::new(3);
    let record = queue
        .enqueue("upload-1", TransferDirection::Upload, 150)
        .unwrap();
    let context = TelegramUploadContext::new(target(3, 64), 150).unwrap();

    context.validate_for(&record).unwrap();
    let protocol = TransferProtocolContext::TelegramUpload(context);
    assert!(matches!(
        protocol,
        TransferProtocolContext::TelegramUpload(_)
    ));
    assert_eq!(record.total_bytes, 150);
}

#[test]
fn telegram_upload_context_rejects_part_count_that_cannot_cover_file_size() {
    let error = TelegramUploadContext::new(target(2, 64), 150).unwrap_err();
    assert_eq!(error.code.to_string(), "INVALID_TRANSFER_STATE");
}

#[test]
fn telegram_upload_context_rejects_unnecessary_extra_part() {
    let error = TelegramUploadContext::new(target(3, 64), 128).unwrap_err();
    assert_eq!(error.code.to_string(), "INVALID_TRANSFER_STATE");
}

#[test]
fn telegram_upload_context_must_match_upload_direction_and_exact_transfer_size() {
    let context = TelegramUploadContext::new(target(2, 64), 100).unwrap();
    let mut queue = TransferQueue::new(3);
    let download = queue
        .enqueue("download-1", TransferDirection::Download, 100)
        .unwrap();
    assert_eq!(
        context
            .validate_for(&download)
            .unwrap_err()
            .code
            .to_string(),
        "INVALID_TRANSFER_STATE"
    );

    let upload = queue
        .enqueue("upload-2", TransferDirection::Upload, 101)
        .unwrap();
    assert_eq!(
        context.validate_for(&upload).unwrap_err().code.to_string(),
        "INVALID_TRANSFER_STATE"
    );
}

#[test]
fn telegram_upload_context_carries_only_validated_sparse_resume_parts() {
    use std::collections::BTreeSet;

    let context = TelegramUploadContext::new(target(4, 64), 200)
        .unwrap()
        .with_resumed_parts(BTreeSet::from([0, 2]))
        .unwrap();
    assert_eq!(context.resumed_parts, BTreeSet::from([0, 2]));

    let error = TelegramUploadContext::new(target(4, 64), 200)
        .unwrap()
        .with_resumed_parts(BTreeSet::from([4]))
        .unwrap_err();
    assert_eq!(error.code.to_string(), "INVALID_TRANSFER_STATE");
}

#[test]
fn telegram_upload_context_validation_rejects_out_of_range_resumed_parts() {
    let mut context = TelegramUploadContext::new(target(2, 64), 100).unwrap();
    context.resumed_parts.insert(2);
    assert_eq!(
        context.validate().unwrap_err().code.to_string(),
        "INVALID_TRANSFER_STATE"
    );
}

#[test]
fn telegram_upload_context_allows_short_final_part_but_not_empty_file() {
    let context = TelegramUploadContext::new(target(2, 64), 65).unwrap();
    let mut queue = TransferQueue::new(3);
    let record = queue
        .enqueue("upload-1", TransferDirection::Upload, 65)
        .unwrap();
    context.validate_for(&record).unwrap();

    assert!(TelegramUploadContext::new(target(0, 64), 0).is_err());
}
