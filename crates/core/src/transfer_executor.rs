use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::sync::{Mutex, mpsc};
use tokio::task::JoinSet;

use crate::{
    CoreError, CoreErrorCode, CoreResult, TelegramUploadContext, TransferCheckpointStore,
    TransferControl, TransferDirection, TransferProtocolContext, TransferQueue,
    TransferQueueSnapshot, TransferRecord, TransferRetryPolicy, UploadPartCheckpointStore,
    UploadPartCheckpointTracker,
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
    sender: mpsc::Sender<TransferProgressUpdate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransferProgressUpdate {
    ConfirmedBytes(u64),
    PartConfirmed(u64),
}

impl TransferProgress {
    /// Reports an offset confirmed by the transport (not merely bytes read locally).
    /// The bounded channel fails explicitly when persistence cannot keep up; callers
    /// must stop/retry rather than silently losing a remote acknowledgement.
    pub fn report(&self, confirmed_bytes: u64) -> CoreResult<()> {
        self.send(TransferProgressUpdate::ConfirmedBytes(confirmed_bytes))
    }

    /// Asynchronously reports transport-confirmed bytes. Unlike the synchronous
    /// compatibility method, this waits for bounded-channel capacity instead of
    /// returning backpressure to the adapter. Successful completion means the
    /// update was accepted by the executor, not yet flushed to its journal.
    pub async fn report_async(&self, confirmed_bytes: u64) -> CoreResult<()> {
        self.send_async(TransferProgressUpdate::ConfirmedBytes(confirmed_bytes))
            .await
    }

    /// Asynchronously reports a remotely confirmed zero-based part index.
    /// The executor remains responsible for durably persisting the checkpoint.
    pub async fn report_part_confirmed_async(&self, part_index: u64) -> CoreResult<()> {
        self.send_async(TransferProgressUpdate::PartConfirmed(part_index))
            .await
    }

    /// Reports a zero-based part index only after the remote protocol confirms it.
    pub fn report_part_confirmed(&self, part_index: u64) -> CoreResult<()> {
        self.send(TransferProgressUpdate::PartConfirmed(part_index))
    }

    async fn send_async(&self, update: TransferProgressUpdate) -> CoreResult<()> {
        self.sender.send(update).await.map_err(|_| {
            CoreError::new(
                CoreErrorCode::Internal,
                "Transfer executor stopped receiving progress updates",
            )
        })
    }

    fn send(&self, update: TransferProgressUpdate) -> CoreResult<()> {
        self.sender.try_send(update).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => CoreError::new(
                CoreErrorCode::ProgressBackpressure,
                "Transfer progress queue is full; transport must stop and retry without dropping the confirmation",
            ),
            mpsc::error::TrySendError::Closed(_) => CoreError::new(
                CoreErrorCode::Internal,
                "Transfer executor stopped receiving progress updates",
            ),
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
    upload_part_checkpoints: Option<Arc<UploadPartCheckpointStore>>,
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
            upload_part_checkpoints: None,
        }
    }

    /// Enables durable per-part Telegram checkpoints. Each confirmed part is flushed
    /// before aggregate byte progress is advanced, preventing unsafe crash recovery.
    pub fn with_upload_part_checkpoint_store(mut self, store: UploadPartCheckpointStore) -> Self {
        self.upload_part_checkpoints = Some(Arc::new(store));
        self
    }

    /// Enqueues work into the executor-owned queue and durably saves the candidate
    /// snapshot before publishing it. This keeps queue mutations and dispatch on
    /// the same in-memory state machine and journal.
    pub async fn enqueue(
        &self,
        id: impl Into<String>,
        direction: TransferDirection,
        total_bytes: u64,
    ) -> CoreResult<TransferRecord> {
        let mut queue = self.queue.lock().await;
        let mut candidate = queue.clone();
        let record = candidate.enqueue(id, direction, total_bytes)?;
        self.save_queue(&candidate).await?;
        *queue = candidate;
        Ok(record)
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
        let mut protocol = protocol;
        if protocol.is_some() && !transport.supports_protocol_context() {
            return Err(CoreError::new(
                CoreErrorCode::InvalidTransferState,
                "Transport adapter does not support protocol context",
            ));
        }
        if let Some(protocol) = protocol.as_ref() {
            let queue = self.queue.lock().await;
            let Some(next) = queue.next_queued() else {
                return Ok(None);
            };
            protocol.validate_for(next)?;
        }
        let part_tracker = self.prepare_part_tracker(&mut protocol).await?;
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

            let (progress_sender, mut progress_receiver) = mpsc::channel(64);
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
                                    if part_tracker.is_some() {
                                        return self.fail_record(
                                            &record.id,
                                            CoreError::new(
                                                CoreErrorCode::InvalidTransferState,
                                                "Telegram part-checkpoint transfers must report confirmed part indexes",
                                            ),
                                        ).await;
                                    }
                                    self.persist_progress(&record.id, confirmed_bytes).await?;
                                }
                                TransferProgressUpdate::PartConfirmed(part_index) => {
                                    let Some(tracker) = part_tracker.as_ref() else {
                                        return self.fail_record(
                                            &record.id,
                                            CoreError::new(
                                                CoreErrorCode::InvalidTransferState,
                                                "Part confirmations require an upload part checkpoint store",
                                            ),
                                        ).await;
                                    };
                                    let Some(TransferProtocolContext::TelegramUpload(context)) = protocol.as_ref() else {
                                        return self.fail_record(
                                            &record.id,
                                            CoreError::new(
                                                CoreErrorCode::InvalidTransferState,
                                                "Part confirmations require Telegram upload context",
                                            ),
                                        ).await;
                                    };
                                    match self.persist_confirmed_part(
                                        &record.id,
                                        tracker,
                                        context,
                                        part_index,
                                    ).await {
                                        Ok(completed_parts) => {
                                            if let Some(TransferProtocolContext::TelegramUpload(context)) =
                                                protocol.as_mut()
                                            {
                                                context.resumed_parts = completed_parts;
                                            }
                                        }
                                        Err(error) => {
                                            return self.fail_record(&record.id, error).await;
                                        }
                                    }
                                }
                            }
                        }
                        break result;
                    }
                    update = progress_receiver.recv(), if progress_open => {
                        match update {
                            Some(TransferProgressUpdate::ConfirmedBytes(confirmed_bytes)) => {
                                if part_tracker.is_some() {
                                    return self.fail_record(
                                        &record.id,
                                        CoreError::new(
                                            CoreErrorCode::InvalidTransferState,
                                            "Telegram part-checkpoint transfers must report confirmed part indexes",
                                        ),
                                    ).await;
                                }
                                self.persist_progress(&record.id, confirmed_bytes).await?;
                            }
                            Some(TransferProgressUpdate::PartConfirmed(part_index)) => {
                                let Some(tracker) = part_tracker.as_ref() else {
                                    return self.fail_record(
                                        &record.id,
                                        CoreError::new(
                                            CoreErrorCode::InvalidTransferState,
                                            "Part confirmations require an upload part checkpoint store",
                                        ),
                                    ).await;
                                };
                                let Some(TransferProtocolContext::TelegramUpload(context)) = protocol.as_ref() else {
                                    return self.fail_record(
                                        &record.id,
                                        CoreError::new(
                                            CoreErrorCode::InvalidTransferState,
                                            "Part confirmations require Telegram upload context",
                                        ),
                                    ).await;
                                };
                                match self.persist_confirmed_part(
                                    &record.id,
                                    tracker,
                                    context,
                                    part_index,
                                ).await {
                                    Ok(completed_parts) => {
                                        if let Some(TransferProtocolContext::TelegramUpload(context)) =
                                            protocol.as_mut()
                                        {
                                            context.resumed_parts = completed_parts;
                                        }
                                    }
                                    Err(error) => {
                                        return self.fail_record(&record.id, error).await;
                                    }
                                }
                            }
                            None => progress_open = false,
                        }
                    }
                }
            };

            match attempt_result {
                Ok(confirmed_bytes) => {
                    if let Some(tracker) = part_tracker.as_ref() {
                        let Some(TransferProtocolContext::TelegramUpload(context)) =
                            protocol.as_ref()
                        else {
                            return self
                                .fail_record(
                                    &record.id,
                                    CoreError::new(
                                        CoreErrorCode::InvalidTransferState,
                                        "Part checkpoint tracker lost its Telegram context",
                                    ),
                                )
                                .await;
                        };
                        if let Err(error) = self.ensure_all_parts_confirmed(tracker, context).await
                        {
                            return self.fail_record(&record.id, error).await;
                        }
                    }

                    let mut queue = self.queue.lock().await;
                    let completion = queue
                        .update_progress(&record.id, confirmed_bytes)
                        .and_then(|_| queue.complete(&record.id));
                    match completion {
                        Ok(completed) => {
                            self.save_queue(&queue).await?;
                            drop(queue);
                            if let Some(tracker) = part_tracker.as_ref() {
                                self.finish_part_tracker(tracker).await?;
                            }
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

    async fn prepare_part_tracker(
        &self,
        protocol: &mut Option<TransferProtocolContext>,
    ) -> CoreResult<Option<Arc<StdMutex<UploadPartCheckpointTracker>>>> {
        let Some(TransferProtocolContext::TelegramUpload(context)) = protocol.as_mut() else {
            return Ok(None);
        };

        let Some(store) = self.upload_part_checkpoints.as_ref().cloned() else {
            if !context.resumed_parts.is_empty() {
                return Err(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    "Resumed Telegram parts require a durable part checkpoint store",
                ));
            }
            return Ok(None);
        };

        let target = context.checkpoint_target.clone();
        let load_store = Arc::clone(&store);
        let (completed, discard_mismatch) = tokio::task::spawn_blocking(move || {
            let checkpoint =
                load_store.load(&target.file_id, target.owner_id.as_deref(), target.dc_id)?;
            match checkpoint {
                Some(checkpoint) => {
                    let matches_target = checkpoint.matches_target(&target)?;
                    let completed = checkpoint.prepare_resume(&target)?;
                    Ok::<_, CoreError>((completed, !matches_target))
                }
                None => Ok((std::collections::BTreeSet::new(), false)),
            }
        })
        .await
        .map_err(|error| {
            CoreError::new(
                CoreErrorCode::Internal,
                format!("Part checkpoint load task failed: {error}"),
            )
        })??;

        if discard_mismatch {
            let remove_store = Arc::clone(&store);
            let remove_target = context.checkpoint_target.clone();
            tokio::task::spawn_blocking(move || {
                remove_store.remove(
                    &remove_target.file_id,
                    remove_target.owner_id.as_deref(),
                    remove_target.dc_id,
                )
            })
            .await
            .map_err(|error| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    format!("Part checkpoint cleanup task failed: {error}"),
                )
            })??;
        }

        context.resumed_parts = completed.clone();
        let tracker = UploadPartCheckpointTracker::new(
            (*store).clone(),
            context.checkpoint_target.clone(),
            completed,
            1,
            Duration::from_secs(1),
        )?;
        Ok(Some(Arc::new(StdMutex::new(tracker))))
    }

    async fn persist_confirmed_part(
        &self,
        id: &str,
        tracker: &Arc<StdMutex<UploadPartCheckpointTracker>>,
        context: &TelegramUploadContext,
        part_index: u64,
    ) -> CoreResult<std::collections::BTreeSet<u64>> {
        let tracker = Arc::clone(tracker);
        let target = context.checkpoint_target.clone();
        let total_bytes = context.total_bytes;
        let (confirmed_bytes, completed_parts) = tokio::task::spawn_blocking(move || {
            let mut tracker = tracker.lock().map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Part checkpoint tracker lock was poisoned",
                )
            })?;
            tracker.mark_completed(part_index)?;
            let completed_parts = tracker.completed_parts().clone();
            let confirmed_bytes = completed_parts.iter().try_fold(0u64, |sum, index| {
                let offset = index.checked_mul(target.part_bytes).ok_or_else(|| {
                    CoreError::new(CoreErrorCode::InvalidTransferState, "Part offset overflow")
                })?;
                let remaining = total_bytes.checked_sub(offset).ok_or_else(|| {
                    CoreError::new(
                        CoreErrorCode::InvalidTransferState,
                        "Part offset exceeds file size",
                    )
                })?;
                sum.checked_add(remaining.min(target.part_bytes))
                    .ok_or_else(|| {
                        CoreError::new(
                            CoreErrorCode::InvalidTransferState,
                            "Confirmed byte count overflow",
                        )
                    })
            })?;
            Ok::<_, CoreError>((confirmed_bytes, completed_parts))
        })
        .await
        .map_err(|error| {
            CoreError::new(
                CoreErrorCode::Internal,
                format!("Part checkpoint worker task failed: {error}"),
            )
        })??;
        self.persist_progress(id, confirmed_bytes).await?;
        Ok(completed_parts)
    }

    async fn ensure_all_parts_confirmed(
        &self,
        tracker: &Arc<StdMutex<UploadPartCheckpointTracker>>,
        context: &TelegramUploadContext,
    ) -> CoreResult<()> {
        let tracker = Arc::clone(tracker);
        let expected_parts = context.checkpoint_target.total_parts;
        tokio::task::spawn_blocking(move || {
            let tracker = tracker.lock().map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Part checkpoint tracker lock was poisoned",
                )
            })?;
            if tracker.completed_parts().len() as u64 != expected_parts {
                return Err(CoreError::new(
                    CoreErrorCode::InvalidTransferState,
                    "Telegram upload completed without confirming every part",
                ));
            }
            Ok(())
        })
        .await
        .map_err(|error| {
            CoreError::new(
                CoreErrorCode::Internal,
                format!("Part checkpoint validation task failed: {error}"),
            )
        })?
    }

    async fn finish_part_tracker(
        &self,
        tracker: &Arc<StdMutex<UploadPartCheckpointTracker>>,
    ) -> CoreResult<()> {
        let tracker = Arc::clone(tracker);
        tokio::task::spawn_blocking(move || {
            let mut tracker = tracker.lock().map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Part checkpoint tracker lock was poisoned",
                )
            })?;
            tracker.finish()
        })
        .await
        .map_err(|error| {
            CoreError::new(
                CoreErrorCode::Internal,
                format!("Part checkpoint finalization task failed: {error}"),
            )
        })?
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

#[cfg(test)]
mod progress_backpressure_tests {
    use super::{TransferProgress, TransferProgressUpdate};
    use crate::CoreErrorCode;
    use tokio::sync::mpsc;

    #[test]
    fn progress_reporters_fail_explicitly_when_the_bounded_queue_is_full() {
        let (sender, mut receiver) = mpsc::channel(1);
        let progress = TransferProgress { sender };

        progress.report_part_confirmed(7).unwrap();
        let error = progress.report_part_confirmed(8).unwrap_err();
        assert_eq!(error.code, CoreErrorCode::ProgressBackpressure);
        assert_eq!(
            receiver.try_recv().unwrap(),
            TransferProgressUpdate::PartConfirmed(7)
        );

        progress.report(1024).unwrap();
        let error = progress.report(2048).unwrap_err();
        assert_eq!(error.code, CoreErrorCode::ProgressBackpressure);
        assert_eq!(
            receiver.try_recv().unwrap(),
            TransferProgressUpdate::ConfirmedBytes(1024)
        );
    }

    #[test]
    fn progress_reporters_fail_when_the_executor_has_stopped_receiving() {
        let (sender, receiver) = mpsc::channel(1);
        drop(receiver);
        let progress = TransferProgress { sender };

        assert_eq!(
            progress.report(1).unwrap_err().code,
            CoreErrorCode::Internal
        );
        assert_eq!(
            progress.report_part_confirmed(0).unwrap_err().code,
            CoreErrorCode::Internal
        );
    }

    #[tokio::test]
    async fn async_progress_waits_for_capacity_instead_of_dropping_confirmations() {
        let (sender, mut receiver) = mpsc::channel(1);
        let progress = TransferProgress { sender };

        progress.report_part_confirmed(7).unwrap();
        let reporter = {
            let progress = progress.clone();
            tokio::spawn(async move { progress.report_part_confirmed_async(8).await })
        };

        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), async {
                while !reporter.is_finished() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .is_err()
        );

        assert_eq!(
            receiver.recv().await,
            Some(TransferProgressUpdate::PartConfirmed(7))
        );
        reporter.await.unwrap().unwrap();
        assert_eq!(
            receiver.recv().await,
            Some(TransferProgressUpdate::PartConfirmed(8))
        );
    }

    #[tokio::test]
    async fn async_progress_returns_error_when_executor_stops_receiving() {
        let (sender, receiver) = mpsc::channel(1);
        drop(receiver);
        let progress = TransferProgress { sender };

        assert_eq!(
            progress.report_async(1).await.unwrap_err().code,
            CoreErrorCode::Internal
        );
        assert_eq!(
            progress
                .report_part_confirmed_async(0)
                .await
                .unwrap_err()
                .code,
            CoreErrorCode::Internal
        );
    }
}
