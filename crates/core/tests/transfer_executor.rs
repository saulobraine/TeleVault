use std::collections::VecDeque;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Mutex;

use televault_core::{
    CoreError, CoreErrorCode, PartCheckpointTarget, TelegramUploadContext, TransferCheckpointStore,
    TransferControl, TransferDirection, TransferExecutor, TransferFailure, TransferProgress,
    TransferProtocolContext, TransferQueue, TransferRecord, TransferRetryPolicy, TransferStatus,
    TransferTransport,
};

struct FakeOutcome {
    progress: Vec<u64>,
    result: Result<u64, TransferFailure>,
}

impl FakeOutcome {
    fn success(offset: u64) -> Self {
        Self {
            progress: vec![offset],
            result: Ok(offset),
        }
    }

    fn failure(message: &str, retryable: bool, progress: Vec<u64>) -> Self {
        let error = CoreError::new(
            if retryable {
                CoreErrorCode::Internal
            } else {
                CoreErrorCode::InvalidTransferState
            },
            message,
        );
        Self {
            progress,
            result: Err(if retryable {
                TransferFailure::retryable(error)
            } else {
                TransferFailure::permanent(error)
            }),
        }
    }
}

struct FakeTransport {
    outcomes: Mutex<VecDeque<FakeOutcome>>,
    calls: Mutex<Vec<TransferRecord>>,
}

impl FakeTransport {
    fn new(outcomes: impl IntoIterator<Item = FakeOutcome>) -> Self {
        Self {
            outcomes: Mutex::new(outcomes.into_iter().collect()),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<TransferRecord> {
        self.calls.lock().unwrap().clone()
    }
}

impl TransferTransport for FakeTransport {
    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(transfer);
            let outcome = self
                .outcomes
                .lock()
                .unwrap()
                .pop_front()
                .expect("fake transport outcome");
            for confirmed_bytes in outcome.progress {
                progress
                    .report_async(confirmed_bytes)
                    .await
                    .map_err(TransferFailure::permanent)?;
            }
            outcome.result
        })
    }
}

struct PartReportingTransport;

impl TransferTransport for PartReportingTransport {
    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            progress.report_part_confirmed(1).unwrap();
            Ok(transfer.total_bytes)
        })
    }
}

struct DurableAcknowledgementTransport {
    journal: PathBuf,
}

impl TransferTransport for DurableAcknowledgementTransport {
    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            progress
                .report_async(37)
                .await
                .map_err(TransferFailure::permanent)?;

            let persisted = TransferCheckpointStore::open(&self.journal)
                .and_then(|store| store.load())
                .map_err(TransferFailure::permanent)?
                .expect("progress acknowledgement must follow a durable journal write");
            assert_eq!(
                persisted.get(&transfer.id).unwrap().transferred_bytes,
                37,
                "transport must observe the persisted offset before report_async resolves"
            );

            Ok(transfer.total_bytes)
        })
    }
}

#[tokio::test]
async fn async_progress_acknowledges_only_after_transfer_checkpoint_is_durable() {
    let directory = tempfile::tempdir().unwrap();
    let journal = directory.path().join("durable-progress-ack.journal");
    let store = TransferCheckpointStore::open(&journal).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("durable-ack", TransferDirection::Upload, 100)
        .unwrap();
    let executor = TransferExecutor::new(queue, store, TransferRetryPolicy::new(1, 2, 2).unwrap());
    let transport = DurableAcknowledgementTransport { journal };

    let completed = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(completed.status, TransferStatus::Completed);
    assert_eq!(completed.transferred_bytes, 100);
}

fn executor() -> (TransferExecutor, tempfile::TempDir) {
    let directory = tempfile::tempdir().unwrap();
    let store = TransferCheckpointStore::open(directory.path().join("executor.journal")).unwrap();
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload-1", TransferDirection::Upload, 100)
        .unwrap();
    let retry = TransferRetryPolicy::new(1, 4, 2).unwrap();
    (TransferExecutor::new(queue, store, retry), directory)
}

#[tokio::test]
async fn executor_enqueue_persists_before_publishing_and_restores_from_same_journal() {
    let directory = tempfile::tempdir().unwrap();
    let journal = directory.path().join("enqueue-before-dispatch.journal");
    let store = TransferCheckpointStore::open(&journal).unwrap();
    let executor = TransferExecutor::new(
        TransferQueue::new(3),
        store,
        TransferRetryPolicy::new(1, 4, 2).unwrap(),
    );

    let record = executor
        .enqueue("queued-by-executor", TransferDirection::Upload, 512)
        .await
        .unwrap();
    assert_eq!(record.status, TransferStatus::Queued);
    assert_eq!(executor.queue_snapshot().await.records, vec![record]);

    let restored = TransferCheckpointStore::open(&journal)
        .unwrap()
        .load()
        .unwrap()
        .expect("enqueue must be durable before returning");
    assert_eq!(restored.to_snapshot().records[0].id, "queued-by-executor");
    assert_eq!(
        restored.to_snapshot().records[0].status,
        TransferStatus::Queued
    );
}

struct ConcurrencyTransport {
    active: std::sync::atomic::AtomicUsize,
    maximum_active: std::sync::atomic::AtomicUsize,
    completed: std::sync::atomic::AtomicUsize,
    first_wave: std::sync::atomic::AtomicUsize,
    first_wave_barrier: std::sync::Arc<tokio::sync::Barrier>,
}

impl ConcurrencyTransport {
    fn new() -> Self {
        Self {
            active: std::sync::atomic::AtomicUsize::new(0),
            maximum_active: std::sync::atomic::AtomicUsize::new(0),
            completed: std::sync::atomic::AtomicUsize::new(0),
            first_wave: std::sync::atomic::AtomicUsize::new(0),
            first_wave_barrier: std::sync::Arc::new(tokio::sync::Barrier::new(2)),
        }
    }
}

impl TransferTransport for ConcurrencyTransport {
    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            use std::sync::atomic::Ordering;
            let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.maximum_active.fetch_max(active, Ordering::SeqCst);
            let wave_position = self.first_wave.fetch_add(1, Ordering::SeqCst);
            if wave_position < 2 {
                self.first_wave_barrier.wait().await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            progress.report(transfer.total_bytes).unwrap();
            self.active.fetch_sub(1, Ordering::SeqCst);
            self.completed.fetch_add(1, Ordering::SeqCst);
            Ok(transfer.total_bytes)
        })
    }
}

#[tokio::test]
async fn executor_runs_multiple_transfers_with_a_bounded_worker_limit() {
    use std::sync::Arc;
    use std::sync::atomic::Ordering;

    let directory = tempfile::tempdir().unwrap();
    let store = TransferCheckpointStore::open(directory.path().join("parallel.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    for id in ["one", "two", "three"] {
        queue.enqueue(id, TransferDirection::Upload, 64).unwrap();
    }
    let executor = Arc::new(TransferExecutor::new(
        queue,
        store,
        TransferRetryPolicy::new(1, 2, 2).unwrap(),
    ));
    let transport = Arc::new(ConcurrencyTransport::new());

    let completed = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        Arc::clone(&executor).run_available(2, Arc::clone(&transport), TransferControl::new()),
    )
    .await
    .expect("two workers must enter the transport concurrently")
    .unwrap();

    assert_eq!(completed.len(), 3);
    assert_eq!(transport.completed.load(Ordering::SeqCst), 3);
    assert_eq!(transport.maximum_active.load(Ordering::SeqCst), 2);
    let snapshot = executor.queue_snapshot().await;
    assert!(
        snapshot
            .records
            .iter()
            .all(|record| record.status == TransferStatus::Completed)
    );
}

struct CancellationAwareTransport {
    started: std::sync::Arc<tokio::sync::Notify>,
}

impl TransferTransport for CancellationAwareTransport {
    fn execute<'a>(
        &'a self,
        _transfer: TransferRecord,
        control: TransferControl,
        _progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            self.started.notify_one();
            control.wait_for_cancellation().await.unwrap();
            Err(TransferFailure::permanent(CoreError::new(
                CoreErrorCode::TransferCancelled,
                "cancelled by test",
            )))
        })
    }
}

#[tokio::test]
async fn batch_cancellation_stops_claiming_queued_transfers() {
    use std::sync::Arc;

    let directory = tempfile::tempdir().unwrap();
    let store =
        TransferCheckpointStore::open(directory.path().join("cancel-batch.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("active", TransferDirection::Upload, 64)
        .unwrap();
    queue
        .enqueue("waiting", TransferDirection::Upload, 64)
        .unwrap();
    let executor = Arc::new(TransferExecutor::new(
        queue,
        store,
        TransferRetryPolicy::new(1, 2, 2).unwrap(),
    ));
    let started = Arc::new(tokio::sync::Notify::new());
    let transport = Arc::new(CancellationAwareTransport {
        started: Arc::clone(&started),
    });
    let control = TransferControl::new();
    let worker_control = control.clone();
    let worker_executor = Arc::clone(&executor);

    let task = tokio::spawn(async move {
        worker_executor
            .run_available(1, transport, worker_control)
            .await
    });
    started.notified().await;
    control.cancel().unwrap();

    let records = task.await.unwrap().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].id, "active");
    assert_eq!(records[0].status, TransferStatus::Cancelled);

    let snapshot = executor.queue_snapshot().await;
    assert_eq!(
        snapshot
            .records
            .iter()
            .find(|record| record.id == "waiting")
            .unwrap()
            .status,
        TransferStatus::Queued
    );
}

struct PartConfirmationTransport {
    parts: Vec<u64>,
    received_contexts: Mutex<Vec<Option<TransferProtocolContext>>>,
}

impl TransferTransport for PartConfirmationTransport {
    fn supports_protocol_context(&self) -> bool {
        true
    }

    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        _progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move { Ok(transfer.total_bytes) })
    }

    fn execute_with_context<'a>(
        &'a self,
        transfer: TransferRecord,
        protocol: Option<TransferProtocolContext>,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        self.received_contexts.lock().unwrap().push(protocol);
        let parts = self.parts.clone();
        Box::pin(async move {
            for part in parts {
                progress
                    .report_part_confirmed_async(part)
                    .await
                    .map_err(TransferFailure::permanent)?;
            }
            Ok(transfer.total_bytes)
        })
    }
}

fn part_executor(directory: &tempfile::TempDir) -> TransferExecutor {
    let journal =
        TransferCheckpointStore::open(directory.path().join("part-executor.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("telegram-upload", TransferDirection::Upload, 100)
        .unwrap();
    TransferExecutor::new(queue, journal, TransferRetryPolicy::new(1, 2, 2).unwrap())
        .with_upload_part_checkpoint_store(televault_core::UploadPartCheckpointStore::new(
            directory.path().join("parts"),
        ))
}

fn part_context() -> TransferProtocolContext {
    TransferProtocolContext::TelegramUpload(
        TelegramUploadContext::new(
            PartCheckpointTarget {
                file_id: "telegram-file-parts".into(),
                total_parts: 2,
                part_bytes: 64,
                content_sha256: "c".repeat(64),
                owner_id: Some("owner-parts".into()),
                dc_id: Some(2),
            },
            100,
        )
        .unwrap(),
    )
}

struct DurablePartAcknowledgementTransport {
    checkpoint_directory: PathBuf,
}

impl TransferTransport for DurablePartAcknowledgementTransport {
    fn supports_protocol_context(&self) -> bool {
        true
    }

    fn execute<'a>(
        &'a self,
        _transfer: TransferRecord,
        _control: TransferControl,
        _progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async {
            Err(TransferFailure::permanent(CoreError::new(
                CoreErrorCode::InvalidTransferState,
                "Telegram protocol context is required",
            )))
        })
    }

    fn execute_with_context<'a>(
        &'a self,
        transfer: TransferRecord,
        protocol: Option<TransferProtocolContext>,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        let checkpoint_directory = self.checkpoint_directory.clone();
        Box::pin(async move {
            let Some(TransferProtocolContext::TelegramUpload(context)) = protocol else {
                return Err(TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    "Telegram upload context is required",
                )));
            };

            progress
                .report_part_confirmed_async(0)
                .await
                .map_err(TransferFailure::permanent)?;

            let checkpoint_store =
                televault_core::UploadPartCheckpointStore::new(checkpoint_directory);
            let checkpoint = checkpoint_store
                .load(
                    &context.checkpoint_target.file_id,
                    context.checkpoint_target.owner_id.as_deref(),
                    context.checkpoint_target.dc_id,
                )
                .map_err(TransferFailure::permanent)?
                .expect("part acknowledgment must follow durable sparse checkpoint write");
            assert!(checkpoint.completed_parts.contains(&0));

            progress
                .report_part_confirmed_async(1)
                .await
                .map_err(TransferFailure::permanent)?;
            let checkpoint = checkpoint_store
                .load(
                    &context.checkpoint_target.file_id,
                    context.checkpoint_target.owner_id.as_deref(),
                    context.checkpoint_target.dc_id,
                )
                .map_err(TransferFailure::permanent)?
                .expect("second part acknowledgment must follow durable checkpoint write");
            assert!(checkpoint.completed_parts.contains(&1));

            Ok(transfer.total_bytes)
        })
    }
}

#[tokio::test]
async fn async_part_confirmation_acknowledges_only_after_sparse_checkpoint_is_durable() {
    let directory = tempfile::tempdir().unwrap();
    let executor = part_executor(&directory);
    let transport = DurablePartAcknowledgementTransport {
        checkpoint_directory: directory.path().join("parts"),
    };

    let completed = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(completed.status, TransferStatus::Completed);
    assert_eq!(completed.transferred_bytes, 100);
}

#[tokio::test]
async fn executor_persists_out_of_order_parts_and_derives_bytes_including_short_final_part() {
    let directory = tempfile::tempdir().unwrap();
    let executor = part_executor(&directory);
    let transport = PartConfirmationTransport {
        parts: vec![1, 0],
        received_contexts: Mutex::new(Vec::new()),
    };

    let record = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(record.transferred_bytes, 100);
    assert!(transport.received_contexts.lock().unwrap()[0].is_some());
    let store = televault_core::UploadPartCheckpointStore::new(directory.path().join("parts"));
    assert!(
        store
            .load("telegram-file-parts", Some("owner-parts"), Some(2))
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn executor_treats_duplicate_part_confirmations_as_idempotent() {
    let directory = tempfile::tempdir().unwrap();
    let executor = part_executor(&directory);
    let transport = PartConfirmationTransport {
        parts: vec![1, 1, 0, 0],
        received_contexts: Mutex::new(Vec::new()),
    };

    let record = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(record.transferred_bytes, 100);
}

#[tokio::test]
async fn executor_resumes_sparse_parts_and_passes_them_to_the_transport() {
    let directory = tempfile::tempdir().unwrap();
    let part_store = televault_core::UploadPartCheckpointStore::new(directory.path().join("parts"));
    let target = PartCheckpointTarget {
        file_id: "telegram-file-parts".into(),
        total_parts: 2,
        part_bytes: 64,
        content_sha256: "c".repeat(64),
        owner_id: Some("owner-parts".into()),
        dc_id: Some(2),
    };
    part_store
        .save(&televault_core::UploadPartCheckpoint::new(&target, [0], 100).unwrap())
        .unwrap();
    let executor = part_executor(&directory);
    let transport = PartConfirmationTransport {
        parts: vec![1],
        received_contexts: Mutex::new(Vec::new()),
    };

    let record = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.transferred_bytes, 100);
    let contexts = transport.received_contexts.lock().unwrap();
    let Some(TransferProtocolContext::TelegramUpload(context)) = contexts[0].as_ref() else {
        panic!("Telegram upload context expected");
    };
    assert_eq!(context.resumed_parts, std::collections::BTreeSet::from([0]));
}

struct RetryPartTransport {
    calls: std::sync::atomic::AtomicUsize,
    resumed_on_retry: Mutex<Vec<std::collections::BTreeSet<u64>>>,
}

impl TransferTransport for RetryPartTransport {
    fn supports_protocol_context(&self) -> bool {
        true
    }

    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        _progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move { Ok(transfer.total_bytes) })
    }

    fn execute_with_context<'a>(
        &'a self,
        transfer: TransferRecord,
        protocol: Option<TransferProtocolContext>,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        let call = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let resumed = match protocol {
            Some(TransferProtocolContext::TelegramUpload(context)) => context.resumed_parts,
            _ => std::collections::BTreeSet::new(),
        };
        self.resumed_on_retry.lock().unwrap().push(resumed);
        Box::pin(async move {
            if call == 0 {
                progress
                    .report_part_confirmed(0)
                    .map_err(TransferFailure::permanent)?;
                return Err(TransferFailure::retryable(CoreError::new(
                    CoreErrorCode::Internal,
                    "temporary connection loss after first confirmed part",
                )));
            }
            progress
                .report_part_confirmed(1)
                .map_err(TransferFailure::permanent)?;
            Ok(transfer.total_bytes)
        })
    }
}

#[tokio::test]
async fn executor_refreshes_resumed_parts_between_retry_attempts() {
    let directory = tempfile::tempdir().unwrap();
    let journal =
        TransferCheckpointStore::open(directory.path().join("retry-parts.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("telegram-upload", TransferDirection::Upload, 100)
        .unwrap();
    let executor =
        TransferExecutor::new(queue, journal, TransferRetryPolicy::new(1, 1, 1).unwrap())
            .with_upload_part_checkpoint_store(televault_core::UploadPartCheckpointStore::new(
                directory.path().join("parts"),
            ));
    let transport = RetryPartTransport {
        calls: std::sync::atomic::AtomicUsize::new(0),
        resumed_on_retry: Mutex::new(Vec::new()),
    };

    let record = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(record.attempts, 2);
    let resumed = transport.resumed_on_retry.lock().unwrap();
    assert!(resumed[0].is_empty());
    assert_eq!(resumed[1], std::collections::BTreeSet::from([0]));
}

#[tokio::test]
async fn executor_rejects_aggregate_byte_progress_in_part_checkpoint_mode() {
    let directory = tempfile::tempdir().unwrap();
    let executor = part_executor(&directory);
    let transport = ContextAwareTransport {
        received: Mutex::new(Vec::new()),
        report_aggregate: true,
    };

    let error = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert_eq!(
        executor.queue_snapshot().await.records[0].status,
        TransferStatus::Failed
    );
    assert_eq!(
        executor.queue_snapshot().await.records[0].transferred_bytes,
        0
    );
}

#[tokio::test]
async fn executor_rejects_upload_completion_when_any_part_was_not_confirmed() {
    let directory = tempfile::tempdir().unwrap();
    let executor = part_executor(&directory);
    let transport = PartConfirmationTransport {
        parts: vec![0],
        received_contexts: Mutex::new(Vec::new()),
    };

    let error = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert_eq!(
        executor.queue_snapshot().await.records[0].status,
        TransferStatus::Failed
    );
    let store = televault_core::UploadPartCheckpointStore::new(directory.path().join("parts"));
    assert_eq!(
        store
            .load("telegram-file-parts", Some("owner-parts"), Some(2))
            .unwrap()
            .unwrap()
            .completed_parts,
        std::collections::BTreeSet::from([0])
    );
}

#[tokio::test]
async fn executor_rejects_telegram_context_without_durable_part_checkpoint_store() {
    let directory = tempfile::tempdir().unwrap();
    let journal =
        TransferCheckpointStore::open(directory.path().join("no-part-store.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("telegram-upload", TransferDirection::Upload, 100)
        .unwrap();
    let executor =
        TransferExecutor::new(queue, journal, TransferRetryPolicy::new(1, 2, 2).unwrap());
    let transport = PartConfirmationTransport {
        parts: vec![0, 1],
        received_contexts: Mutex::new(Vec::new()),
    };

    let error = executor
        .run_next_with_context(&transport, Some(part_context()), TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert!(transport.received_contexts.lock().unwrap().is_empty());
    let record = executor.queue_snapshot().await.records.remove(0);
    assert_eq!(record.status, TransferStatus::Queued);
    assert_eq!(record.transferred_bytes, 0);
}

#[tokio::test]
async fn executor_rejects_part_confirmation_until_part_checkpoint_store_is_configured() {
    let (executor, _directory) = executor();
    let error = executor
        .run_next(&PartReportingTransport, TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    let record = executor.queue_snapshot().await.records.remove(0);
    assert_eq!(record.status, TransferStatus::Failed);
    assert_eq!(record.transferred_bytes, 0);
}

#[tokio::test]
async fn executor_runs_queued_transfer_and_persists_completion() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([FakeOutcome::success(100)]);
    let record = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(record.transferred_bytes, 100);
    assert_eq!(record.attempts, 1);
    assert_eq!(transport.calls().len(), 1);
    assert_eq!(
        executor
            .checkpoint_store()
            .load()
            .unwrap()
            .unwrap()
            .get("upload-1")
            .unwrap()
            .status,
        TransferStatus::Completed
    );
}

#[tokio::test]
async fn executor_persists_incremental_transport_confirmed_progress() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([
        FakeOutcome {
            progress: vec![25, 60],
            result: Err(TransferFailure::retryable(CoreError::new(
                CoreErrorCode::Internal,
                "connection interrupted after confirmed parts",
            ))),
        },
        FakeOutcome::success(100),
    ]);

    let record = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(record.attempts, 2);
    assert_eq!(transport.calls()[0].transferred_bytes, 0);
    assert_eq!(transport.calls()[1].transferred_bytes, 60);
    assert_eq!(record.transferred_bytes, 100);
}

#[tokio::test]
async fn executor_retries_only_classified_transient_failures() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([
        FakeOutcome::failure("temporary transport failure", true, vec![]),
        FakeOutcome::success(100),
    ]);

    let record = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(record.attempts, 2);
    assert_eq!(transport.calls().len(), 2);
    assert_eq!(transport.calls()[0].attempts, 1);
    assert_eq!(transport.calls()[1].attempts, 2);
}

#[tokio::test]
async fn executor_does_not_retry_permanent_transport_failures() {
    let (executor, _directory) = executor();
    let transport =
        FakeTransport::new([FakeOutcome::failure("invalid remote target", false, vec![])]);

    let error = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert_eq!(transport.calls().len(), 1);
    assert_eq!(
        executor
            .queue_snapshot()
            .await
            .records
            .iter()
            .find(|record| record.id == "upload-1")
            .unwrap()
            .status,
        TransferStatus::Failed
    );
}

#[tokio::test]
async fn executor_marks_transfer_failed_when_transport_reports_invalid_progress() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([FakeOutcome {
        progress: vec![70, 60],
        result: Ok(100),
    }]);

    let error = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    let restored = executor.checkpoint_store().load().unwrap().unwrap();
    let record = restored.get("upload-1").unwrap();
    assert_eq!(record.status, TransferStatus::Failed);
    assert_eq!(record.transferred_bytes, 70);
}

#[tokio::test]
async fn executor_marks_transfer_failed_when_transport_reports_invalid_final_offset() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([FakeOutcome {
        progress: vec![],
        result: Ok(101),
    }]);

    let error = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert_eq!(
        executor
            .queue_snapshot()
            .await
            .records
            .iter()
            .find(|record| record.id == "upload-1")
            .unwrap()
            .status,
        TransferStatus::Failed
    );
    assert_eq!(
        executor
            .checkpoint_store()
            .load()
            .unwrap()
            .unwrap()
            .get("upload-1")
            .unwrap()
            .status,
        TransferStatus::Failed
    );
}

#[tokio::test]
async fn executor_persists_terminal_cancellation_without_calling_transport() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([FakeOutcome::success(100)]);
    let control = TransferControl::new();
    control.cancel().unwrap();

    let record = executor
        .run_next(&transport, control)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(record.status, TransferStatus::Cancelled);
    assert!(transport.calls().is_empty());
    assert_eq!(
        executor
            .checkpoint_store()
            .load()
            .unwrap()
            .unwrap()
            .get("upload-1")
            .unwrap()
            .status,
        TransferStatus::Cancelled
    );
}

#[tokio::test]
async fn executor_waits_while_paused_before_starting_transport() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([FakeOutcome::success(100)]);
    let control = TransferControl::new();
    control.pause().unwrap();
    let worker_control = control.clone();

    let task = tokio::spawn(async move {
        let result = executor.run_next(&transport, worker_control).await;
        (executor, result, transport)
    });
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    control.resume().unwrap();

    let (executor, result, transport) = task.await.unwrap();
    let record = result.unwrap().unwrap();
    assert_eq!(record.status, TransferStatus::Completed);
    assert_eq!(transport.calls().len(), 1);
    assert_eq!(
        executor
            .queue_snapshot()
            .await
            .records
            .iter()
            .find(|record| record.id == "upload-1")
            .unwrap()
            .status,
        TransferStatus::Completed
    );
}

#[tokio::test]
async fn executor_cancellation_interrupts_retry_backoff() {
    use std::sync::Arc;

    let directory = tempfile::tempdir().unwrap();
    let store = TransferCheckpointStore::open(directory.path().join("executor.journal")).unwrap();
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload-1", TransferDirection::Upload, 100)
        .unwrap();
    let retry = TransferRetryPolicy::new(5_000, 5_000, 1).unwrap();
    let executor = TransferExecutor::new(queue, store, retry);
    let transport = Arc::new(FakeTransport::new([FakeOutcome::failure(
        "temporary failure",
        true,
        vec![],
    )]));
    let worker_transport = Arc::clone(&transport);
    let control = TransferControl::new();
    let worker_control = control.clone();

    let task = tokio::spawn(async move {
        let result = executor
            .run_next(worker_transport.as_ref(), worker_control)
            .await;
        (executor, result)
    });

    while transport.calls().is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    }
    control.cancel().unwrap();

    let (executor, result) = tokio::time::timeout(std::time::Duration::from_millis(250), task)
        .await
        .expect("cancellation should interrupt retry backoff")
        .unwrap();
    let record = result.unwrap().unwrap();
    assert_eq!(record.status, TransferStatus::Cancelled);
    assert_eq!(
        executor
            .checkpoint_store()
            .load()
            .unwrap()
            .unwrap()
            .get("upload-1")
            .unwrap()
            .status,
        TransferStatus::Cancelled
    );
}

#[tokio::test]
async fn executor_leaves_exhausted_transfer_failed_and_durable() {
    let (executor, _directory) = executor();
    let transport = FakeTransport::new([
        FakeOutcome::failure("first failure", true, vec![]),
        FakeOutcome::failure("second failure", true, vec![]),
        FakeOutcome::failure("third failure", true, vec![]),
    ]);

    let error = executor
        .run_next(&transport, TransferControl::new())
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::Internal);
    assert_eq!(transport.calls().len(), 3);
    let restored = executor.checkpoint_store().load().unwrap().unwrap();
    let record = restored.get("upload-1").unwrap();
    assert_eq!(record.status, TransferStatus::Failed);
    assert_eq!(record.attempts, 3);
}

struct ContextAwareTransport {
    received: Mutex<Vec<Option<TransferProtocolContext>>>,
    report_aggregate: bool,
}

impl TransferTransport for ContextAwareTransport {
    fn supports_protocol_context(&self) -> bool {
        true
    }

    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        Box::pin(async move {
            progress.report(transfer.total_bytes).unwrap();
            Ok(transfer.total_bytes)
        })
    }

    fn execute_with_context<'a>(
        &'a self,
        transfer: TransferRecord,
        protocol: Option<TransferProtocolContext>,
        _control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        self.received.lock().unwrap().push(protocol.clone());
        let report_aggregate = self.report_aggregate;
        Box::pin(async move {
            if report_aggregate {
                progress
                    .report_async(transfer.total_bytes)
                    .await
                    .map_err(TransferFailure::permanent)?;
                return Ok(transfer.total_bytes);
            }
            let Some(TransferProtocolContext::TelegramUpload(context)) = protocol else {
                return Err(TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    "Telegram context expected in test transport",
                )));
            };
            for part_index in 0..context.checkpoint_target.total_parts {
                progress
                    .report_part_confirmed_async(part_index)
                    .await
                    .map_err(TransferFailure::permanent)?;
            }
            Ok(transfer.total_bytes)
        })
    }
}

fn telegram_context(total_bytes: u64) -> TransferProtocolContext {
    let part_bytes = 64;
    let total_parts = total_bytes.div_ceil(part_bytes);
    TransferProtocolContext::TelegramUpload(
        TelegramUploadContext::new(
            PartCheckpointTarget {
                file_id: "file-ctx".to_owned(),
                total_parts,
                part_bytes,
                content_sha256: "b".repeat(64),
                owner_id: Some("owner-ctx".to_owned()),
                dc_id: Some(2),
            },
            total_bytes,
        )
        .unwrap(),
    )
}

#[tokio::test]
async fn executor_passes_typed_protocol_context_to_transport_without_changing_record() {
    let directory = tempfile::tempdir().unwrap();
    let store = TransferCheckpointStore::open(directory.path().join("context.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    let queued = queue
        .enqueue("upload-context", TransferDirection::Upload, 100)
        .unwrap();
    let executor = TransferExecutor::new(queue, store, TransferRetryPolicy::new(1, 2, 2).unwrap())
        .with_upload_part_checkpoint_store(televault_core::UploadPartCheckpointStore::new(
            directory.path().join("context-parts"),
        ));
    let transport = ContextAwareTransport {
        received: Mutex::new(Vec::new()),
        report_aggregate: false,
    };

    let completed = executor
        .run_next_with_context(
            &transport,
            Some(telegram_context(100)),
            TransferControl::new(),
        )
        .await
        .unwrap()
        .unwrap();

    assert_eq!(completed.id, queued.id);
    assert_eq!(completed.total_bytes, queued.total_bytes);
    assert_eq!(transport.received.lock().unwrap().len(), 1);
    assert!(matches!(
        transport.received.lock().unwrap()[0],
        Some(TransferProtocolContext::TelegramUpload(_))
    ));
}

#[tokio::test]
async fn executor_rejects_protocol_context_mismatch_before_claiming_transfer() {
    let directory = tempfile::tempdir().unwrap();
    let store =
        TransferCheckpointStore::open(directory.path().join("context-mismatch.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("download-context", TransferDirection::Download, 100)
        .unwrap();
    let executor = TransferExecutor::new(queue, store, TransferRetryPolicy::new(1, 2, 2).unwrap());
    let transport = FakeTransport::new([FakeOutcome::success(100)]);

    let error = executor
        .run_next_with_context(
            &transport,
            Some(telegram_context(100)),
            TransferControl::new(),
        )
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert!(transport.calls().is_empty());
    assert_eq!(
        executor.queue_snapshot().await.records[0].status,
        TransferStatus::Queued
    );
}

#[tokio::test]
async fn executor_rejects_protocol_context_for_legacy_adapter_before_claiming_transfer() {
    let directory = tempfile::tempdir().unwrap();
    let store =
        TransferCheckpointStore::open(directory.path().join("legacy-context.journal")).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload-legacy", TransferDirection::Upload, 100)
        .unwrap();
    let executor = TransferExecutor::new(queue, store, TransferRetryPolicy::new(1, 2, 2).unwrap());
    let transport = FakeTransport::new([FakeOutcome::success(100)]);

    let error = executor
        .run_next_with_context(
            &transport,
            Some(telegram_context(100)),
            TransferControl::new(),
        )
        .await
        .unwrap_err();

    assert_eq!(error.code, CoreErrorCode::InvalidTransferState);
    assert!(transport.calls().is_empty());
    assert_eq!(
        executor.queue_snapshot().await.records[0].status,
        TransferStatus::Queued
    );
}
