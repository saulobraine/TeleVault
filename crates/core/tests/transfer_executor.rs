use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use televault_core::{
    CoreError, CoreErrorCode, TransferCheckpointStore, TransferControl, TransferDirection,
    TransferExecutor, TransferFailure, TransferProgress, TransferQueue, TransferRecord,
    TransferRetryPolicy, TransferStatus, TransferTransport,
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
                progress.report(confirmed_bytes).unwrap();
            }
            outcome.result
        })
    }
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

struct ConcurrencyTransport {
    active: std::sync::atomic::AtomicUsize,
    maximum_active: std::sync::atomic::AtomicUsize,
    completed: std::sync::atomic::AtomicUsize,
}

impl ConcurrencyTransport {
    fn new() -> Self {
        Self {
            active: std::sync::atomic::AtomicUsize::new(0),
            maximum_active: std::sync::atomic::AtomicUsize::new(0),
            completed: std::sync::atomic::AtomicUsize::new(0),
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

    let completed = Arc::clone(&executor)
        .run_available(2, Arc::clone(&transport), TransferControl::new())
        .await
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
