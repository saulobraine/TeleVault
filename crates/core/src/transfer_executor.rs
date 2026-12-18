use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use tokio::sync::mpsc;

use crate::{
    CoreError, CoreErrorCode, CoreResult, TransferCheckpointStore, TransferControl, TransferQueue,
    TransferRecord, TransferRetryPolicy,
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
    sender: mpsc::UnboundedSender<u64>,
}

impl TransferProgress {
    /// Reports an offset confirmed by the transport (not merely bytes read locally).
    pub fn report(&self, confirmed_bytes: u64) -> CoreResult<()> {
        self.sender.send(confirmed_bytes).map_err(|_| {
            crate::CoreError::new(
                CoreErrorCode::Internal,
                "Transfer executor stopped receiving progress updates",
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
}

/// Sequential async executor composing queue state, cooperative control,
/// bounded retry policy, and durable checkpoints.
///
/// The transport returns its authoritative final byte offset. Implementations
/// must observe the supplied control while performing long-running work.
pub struct TransferExecutor {
    queue: TransferQueue,
    checkpoints: TransferCheckpointStore,
    retry_policy: TransferRetryPolicy,
}

impl TransferExecutor {
    pub fn new(
        queue: TransferQueue,
        checkpoints: TransferCheckpointStore,
        retry_policy: TransferRetryPolicy,
    ) -> Self {
        Self {
            queue,
            checkpoints,
            retry_policy,
        }
    }

    /// Runs the next queued transfer, retrying failed attempts within the queue budget.
    /// Returns None when no transfer is queued.
    pub async fn run_next<T: TransferTransport>(
        &mut self,
        transport: &T,
        control: TransferControl,
    ) -> CoreResult<Option<TransferRecord>> {
        let Some(mut record) = self.queue.start_next()? else {
            return Ok(None);
        };
        self.checkpoints.save(&self.queue)?;

        loop {
            if control.wait_until_running().await.is_err() {
                let cancelled = self.queue.cancel(&record.id)?;
                self.checkpoints.save(&self.queue)?;
                return Ok(Some(cancelled));
            }

            let (progress_sender, mut progress_receiver) = mpsc::unbounded_channel();
            let attempt = transport.execute(
                record.clone(),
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
                        while let Ok(confirmed_bytes) = progress_receiver.try_recv() {
                            if let Err(error) = self.queue.update_progress(&record.id, confirmed_bytes) {
                                self.queue.fail(&record.id)?;
                                self.checkpoints.save(&self.queue)?;
                                return Err(error);
                            }
                            self.checkpoints.save(&self.queue)?;
                        }
                        break result;
                    }
                    update = progress_receiver.recv(), if progress_open => {
                        match update {
                            Some(confirmed_bytes) => {
                                if let Err(error) = self.queue.update_progress(&record.id, confirmed_bytes) {
                                    self.queue.fail(&record.id)?;
                                    self.checkpoints.save(&self.queue)?;
                                    return Err(error);
                                }
                                self.checkpoints.save(&self.queue)?;
                            }
                            None => progress_open = false,
                        }
                    }
                }
            };

            match attempt_result {
                Ok(confirmed_bytes) => {
                    let completion = self
                        .queue
                        .update_progress(&record.id, confirmed_bytes)
                        .and_then(|_| self.queue.complete(&record.id));
                    match completion {
                        Ok(completed) => {
                            self.checkpoints.save(&self.queue)?;
                            return Ok(Some(completed));
                        }
                        Err(error) => {
                            self.queue.fail(&record.id)?;
                            self.checkpoints.save(&self.queue)?;
                            return Err(error);
                        }
                    }
                }
                Err(failure)
                    if failure.error.code == CoreErrorCode::TransferCancelled
                        || control.is_cancelled() =>
                {
                    let cancelled = self.queue.cancel(&record.id)?;
                    self.checkpoints.save(&self.queue)?;
                    return Ok(Some(cancelled));
                }
                Err(failure) => {
                    self.queue.fail(&record.id)?;
                    self.checkpoints.save(&self.queue)?;

                    if !failure.retryable || self.queue.retry(&record.id).is_err() {
                        return Err(failure.error);
                    }
                    self.checkpoints.save(&self.queue)?;

                    let delay: Duration = self.retry_policy.delay_for_retry(record.attempts);
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = control.wait_for_cancellation() => {
                            let cancelled = self.queue.cancel(&record.id)?;
                            self.checkpoints.save(&self.queue)?;
                            return Ok(Some(cancelled));
                        }
                    }

                    if control.wait_until_running().await.is_err() {
                        let cancelled = self.queue.cancel(&record.id)?;
                        self.checkpoints.save(&self.queue)?;
                        return Ok(Some(cancelled));
                    }

                    record = self.queue.start(&record.id)?;
                    self.checkpoints.save(&self.queue)?;
                }
            }
        }
    }

    pub fn queue(&self) -> &TransferQueue {
        &self.queue
    }

    pub fn checkpoint_store(&self) -> &TransferCheckpointStore {
        &self.checkpoints
    }

    pub fn into_queue(self) -> TransferQueue {
        self.queue
    }
}
