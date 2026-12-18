use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, mpsc};
use tokio::task::JoinSet;

use crate::{
    CoreError, CoreErrorCode, CoreResult, TransferCheckpointStore, TransferControl,
    TransferProtocolContext, TransferQueue, TransferQueueSnapshot, TransferRecord,
    TransferRetryPolicy,
};

/// A transport failure with an explicit retry classification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferFailure {
    pub error: CoreError,
    pub retryable: bool,
}

impl TransferFailure {
    pub fn retryable(error: CoreError) -> Self {
        Self {
            error,
            retryable: true,
        }
    }

    pub fn permanent(error: CoreError) -> Self {
        Self {
            error,
            retryable: false,
        }
    }
}

/// Cloneable progress reporter for transport-confirmed byte offsets.
#[derive(Debug, Clone)]
pub struct TransferProgress {
    sender: mpsc::UnboundedSender<TransferProgressUpdate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransferProgressUpdate {
    ConfirmedBytes(u64),
    PartConfirmed(u64),
}

impl TransferProgress {
    /// Reports an offset confirmed by the transport (not merely bytes read locally).
    pub fn report(&self, confirmed_bytes: u64) -> CoreResult<()> {
        self.sender
            .send(TransferProgressUpdate::ConfirmedBytes(confirmed_bytes))
            .map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Transfer executor stopped receiving progress updates",
                )
            })
    }

    /// Reports a zero-based part index only after the remote protocol confirms it.
    pub fn report_part_confirmed(&self, part_index: u64) -> CoreResult<()> {
        self.sender
            .send(TransferProgressUpdate::PartConfirmed(part_index))
            .map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Transfer executor stopped receiving part confirmations",
                )
            })
    }
}

/// Transport boundary implemented by protocol adapters such as GramJS. Adapters
/// should report each durably confirmed part through TransferProgress.
pub trait TransferTransport: Send + Sync {
    fn execute<'a>(
        &'a self,
        transfer: TransferRecord,
        control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>>;

    /// Whether this adapter consumes typed protocol metadata.
    fn supports_protocol_context(&self) -> bool {
        false
    }

    /// Context-aware extension point. Legacy adapters reject metadata rather than silently dropping it.
    fn execute_with_context<'a>(
        &'a self,
        transfer: TransferRecord,
        _protocol: Option<TransferProtocolContext>,
        control: TransferControl,
        progress: TransferProgress,
    ) -> Pin<Box<dyn Future<Output = Result<u64, TransferFailure>> + Send + 'a>> {
        if _protocol.is_some() {
            return Box::pin(async {
                Err(TransferFailure::permanent(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    "Transport adapter does not support protocol context",
                )))
            });
        }
        self.execute(transfer, control, progress)
    }
}

/// Async executor composing queue state, cooperative control, bounded retry,
/// incremental progress persistence, and a durable checkpoint journal.
pub struct TransferExecutor {
    queue: Arc<Mutex<TransferQueue>>,
    checkpoints: Arc<TransferCheckpointStore>,
    checkpoint_gate: Arc<Mutex<()>>,
    retry_policy: TransferRetryPolicy,
}

impl TransferExecutor {
    pub fn new(
        queue: TransferQueue,
        checkpoints: TransferCheckpointStore,
        retry_policy: TransferRetryPolicy,
    ) -> Self {
        Self {
            queue: Arc::new(Mutex::new(queue)),
            checkpoints: Arc::new(checkpoints),
            checkpoint_gate: Arc::new(Mutex::new(())),
            retry_policy,
        }
    }

    /// Runs the next queued transfer. Concurrent callers claim distinct records
    /// under the queue lock; returns None when no queued work remains.
    pub async fn run_next<T: TransferTransport>(
        &self,
        transport: &T,
        control: TransferControl,
    ) -> CoreResult<Option<TransferRecord>> {
        self.run_next_with_context(transport, None, control).await
    }

    /// Runs one transfer while supplying protocol metadata separately from its queue record.
    pub async fn run_next_with_context<T: TransferTransport>(
        &self,
        transport: &T,
        protocol: Option<TransferProtocolContext>,
        control: TransferControl,
    ) -> CoreResult<Option<TransferRecord>> {
        if protocol.is_some() && !transport.supports_protocol_context() {
            return Err(CoreError::new(
                CoreErrorCode::InvalidTransferState,
                "Transport adapter does not support protocol context",
            ));
        }
        let mut record = {
            let mut queue = self.queue.lock().await;
            if let (Some(protocol), Some(next)) = (&protocol, queue.next_queued()) {
                protocol.validate_for(next)?;
            }
            let Some(record) = queue.start_next()? else {
                return Ok(None);
            };
            self.save_queue(&queue).await?;
            record
        };

        loop {
            if control.wait_until_running().await.is_err() {
                return self.cancel_record(&record.id).await.map(Some);
            }

            let (progress_sender, mut progress_receiver) = mpsc::unbounded_channel();
            let attempt = transport.execute_with_context(
                record.clone(),
                protocol.clone(),
                control.clone(),
                TransferProgress {
                    sender: progress_sender,
                },
            );
            tokio::pin!(attempt);
            let mut progress_open = true;

            let attempt_result = loop {
                tokio::select! {
                    result = &mut attempt => {
                        while let Ok(update) = progress_receiver.try_recv() {
                            match update {
                                TransferProgressUpdate::ConfirmedBytes(confirmed_bytes) => {
                                    self.persist_progress(&record.id, confirmed_bytes).await?;
                                }
                                TransferProgressUpdate::PartConfirmed(_) => {
                                    return self.fail_record(
                                        &record.id,
                                        CoreError::new(
                                            CoreErrorCode::InvalidTransferState,
                                            "Part confirmations require an upload part checkpoint store",
                                        ),
                                    ).await;
                                }
                            }
                        }
                        break result;
                    }
                    update = progress_receiver.recv(), if progress_open => {
                        match update {
                            Some(TransferProgressUpdate::ConfirmedBytes(confirmed_bytes)) => {
                                self.persist_progress(&record.id, confirmed_bytes).await?;
                            }
                            Some(TransferProgressUpdate::PartConfirmed(_)) => {
                                return self.fail_record(
                                    &record.id,
                                    CoreError::new(
                                        CoreErrorCode::InvalidTransferState,
                                        "Part confirmations require an upload part checkpoint store",
                                    ),
                                ).await;
                            }
                            None => progress_open = false,
                        }
                    }
                }
            };

            match attempt_result {
                Ok(confirmed_bytes) => {
                    let mut queue = self.queue.lock().await;
                    let completion = queue
                        .update_progress(&record.id, confirmed_bytes)
                        .and_then(|_| queue.complete(&record.id));
                    match completion {
                        Ok(completed) => {
                            self.save_queue(&queue).await?;
                            return Ok(Some(completed));
                        }
                        Err(error) => {
                            queue.fail(&record.id)?;
                            self.save_queue(&queue).await?;
                            return Err(error);
                        }
                    }
                }
                Err(failure)
                    if failure.error.code == CoreErrorCode::TransferCancelled
                        || control.is_cancelled() =>
                {
                    return self.cancel_record(&record.id).await.map(Some);
                }
                Err(failure) => {
                    let retry_record = {
                        let mut queue = self.queue.lock().await;
                        queue.fail(&record.id)?;
                        self.save_queue(&queue).await?;

                        if !failure.retryable || queue.retry(&record.id).is_err() {
                            return Err(failure.error);
                        }
                        self.save_queue(&queue).await?;
                        queue.get(&record.id).cloned().ok_or_else(|| {
                            CoreError::new(
                                CoreErrorCode::TransferNotFound,
                                "Transfer disappeared during retry",
                            )
                        })?
                    };

                    let delay: Duration = self.retry_policy.delay_for_retry(record.attempts);
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = control.wait_for_cancellation() => {
                            return self.cancel_record(&record.id).await.map(Some);
                        }
                    }

                    if control.wait_until_running().await.is_err() {
                        return self.cancel_record(&record.id).await.map(Some);
                    }

                    record = {
                        let mut queue = self.queue.lock().await;
                        let started = queue.start(&retry_record.id)?;
                        self.save_queue(&queue).await?;
                        started
                    };
                }
            }
        }
    }

    /// Runs queued transfers with a real upper bound on concurrent transport workers.
    /// A shared control pauses/cancels the whole batch.
    pub async fn run_available<T: TransferTransport + 'static>(
        self: &Arc<Self>,
        max_concurrent: usize,
        transport: Arc<T>,
        control: TransferControl,
    ) -> CoreResult<Vec<TransferRecord>> {
        if max_concurrent == 0 {
            return Ok(Vec::new());
        }

        let mut workers = JoinSet::new();
        for _ in 0..max_concurrent {
            let executor = Arc::clone(self);
            let transport = Arc::clone(&transport);
            let control = control.clone();
            workers.spawn(async move {
                let mut completed = Vec::new();
                while !control.is_cancelled() {
                    match executor
                        .run_next(transport.as_ref(), control.clone())
                        .await?
                    {
                        Some(record) => completed.push(record),
                        None => break,
                    }
                }
                CoreResult::Ok(completed)
            });
        }

        let mut completed = Vec::new();
        let mut first_error = None;
        while let Some(result) = workers.join_next().await {
            match result {
                Ok(Ok(mut records)) => completed.append(&mut records),
                Ok(Err(error)) if first_error.is_none() => first_error = Some(error),
                Err(error) if first_error.is_none() => {
                    first_error = Some(CoreError::new(
                        CoreErrorCode::Internal,
                        format!("Transfer worker task failed: {error}"),
                    ));
                }
                _ => {}
            }
        }

        if let Some(error) = first_error {
            return Err(error);
        }
        completed.sort_by_key(|record| record.sequence);
        Ok(completed)
    }

    pub async fn queue_snapshot(&self) -> TransferQueueSnapshot {
        self.queue.lock().await.to_snapshot()
    }

    async fn save_queue(&self, queue: &TransferQueue) -> CoreResult<()> {
        let checkpoints = Arc::clone(&self.checkpoints);
        let checkpoint_gate = Arc::clone(&self.checkpoint_gate);
        let guard = checkpoint_gate.lock_owned().await;
        let snapshot = queue.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            checkpoints.save(&snapshot)
        })
        .await
        .map_err(|error| {
            CoreError::new(
                CoreErrorCode::Internal,
                format!("Checkpoint worker task failed: {error}"),
            )
        })?
    }

    pub fn checkpoint_store(&self) -> &TransferCheckpointStore {
        &self.checkpoints
    }

    async fn persist_progress(&self, id: &str, confirmed_bytes: u64) -> CoreResult<()> {
        let mut queue = self.queue.lock().await;
        if let Err(error) = queue.update_progress(id, confirmed_bytes) {
            queue.fail(id)?;
            self.save_queue(&queue).await?;
            return Err(error);
        }
        self.save_queue(&queue).await
    }

    async fn fail_record<T>(&self, id: &str, error: CoreError) -> CoreResult<T> {
        let mut queue = self.queue.lock().await;
        queue.fail(id)?;
        self.save_queue(&queue).await?;
        Err(error)
    }

    async fn cancel_record(&self, id: &str) -> CoreResult<TransferRecord> {
        let mut queue = self.queue.lock().await;
        let cancelled = queue.cancel(id)?;
        self.save_queue(&queue).await?;
        Ok(cancelled)
    }
}
