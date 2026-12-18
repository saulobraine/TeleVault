use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::{CoreError, CoreErrorCode, CoreResult};

const TRANSFER_CHECKPOINT_SCHEMA_VERSION: u32 = 1;

/// Deterministic exponential retry schedule shared by transfer adapters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransferRetryPolicy {
    initial_delay_ms: u64,
    max_delay_ms: u64,
    multiplier: u32,
}

impl TransferRetryPolicy {
    /// Creates a retry schedule with a non-zero initial delay and a bounded ceiling.
    pub fn new(initial_delay_ms: u64, max_delay_ms: u64, multiplier: u32) -> CoreResult<Self> {
        if initial_delay_ms == 0 || max_delay_ms < initial_delay_ms || multiplier == 0 {
            return Err(invalid_transfer("Retry backoff configuration is invalid"));
        }
        Ok(Self {
            initial_delay_ms,
            max_delay_ms,
            multiplier,
        })
    }

    /// Returns the delay for a 1-based retry number; zero is treated as the first retry.
    pub fn delay_for_retry(&self, retry_number: u32) -> Duration {
        let mut delay = self.initial_delay_ms;
        for _ in 1..retry_number {
            if delay >= self.max_delay_ms || self.multiplier == 1 {
                break;
            }
            delay = delay
                .checked_mul(u64::from(self.multiplier))
                .unwrap_or(self.max_delay_ms)
                .min(self.max_delay_ms);
        }
        Duration::from_millis(delay)
    }
}
const MAX_TRANSFER_CHECKPOINT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferStatus {
    Queued,
    Running,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

impl TransferStatus {
    fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferRecord {
    pub id: String,
    pub sequence: u64,
    pub direction: TransferDirection,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub attempts: u32,
    pub status: TransferStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferQueueSnapshot {
    pub schema_version: u32,
    pub max_attempts: u32,
    pub next_sequence: u64,
    pub records: Vec<TransferRecord>,
}

#[derive(Debug, Clone)]
pub struct TransferQueue {
    records: BTreeMap<String, TransferRecord>,
    max_attempts: u32,
    next_sequence: u64,
}

impl TransferQueue {
    pub fn new(max_attempts: u32) -> Self {
        Self {
            records: BTreeMap::new(),
            max_attempts: max_attempts.max(1),
            next_sequence: 1,
        }
    }

    pub fn enqueue(
        &mut self,
        id: impl Into<String>,
        direction: TransferDirection,
        total_bytes: u64,
    ) -> CoreResult<TransferRecord> {
        let id = id.into();
        if id.trim().is_empty() || total_bytes == 0 {
            return Err(invalid_transfer("Transfer id and size must be non-empty"));
        }
        if self.records.contains_key(&id) {
            return Err(CoreError::new(
                CoreErrorCode::TransferConflict,
                "Transfer id already exists",
            ));
        }

        let sequence = self.next_sequence;
        self.next_sequence = self.next_sequence.checked_add(1).ok_or_else(|| {
            CoreError::new(CoreErrorCode::Internal, "Transfer sequence exhausted")
        })?;
        let record = TransferRecord {
            id: id.clone(),
            sequence,
            direction,
            total_bytes,
            transferred_bytes: 0,
            attempts: 0,
            status: TransferStatus::Queued,
        };
        self.records.insert(id, record.clone());
        Ok(record)
    }

    pub fn get(&self, id: &str) -> Option<&TransferRecord> {
        self.records.get(id)
    }

    pub fn next_queued(&self) -> Option<&TransferRecord> {
        self.records
            .values()
            .filter(|record| record.status == TransferStatus::Queued)
            .min_by_key(|record| record.sequence)
    }

    pub fn start_next(&mut self) -> CoreResult<Option<TransferRecord>> {
        let id = match self.next_queued() {
            Some(record) => record.id.clone(),
            None => return Ok(None),
        };
        self.start(&id).map(Some)
    }

    /// Starts FIFO-ordered queued transfers until the active worker limit is reached.
    /// Paused transfers retain their slots so a pause cannot silently oversubscribe
    /// the transport when the transfer is resumed.
    pub fn start_available(&mut self, max_concurrent: usize) -> CoreResult<Vec<TransferRecord>> {
        if max_concurrent == 0 {
            return Ok(Vec::new());
        }
        let active = self
            .records
            .values()
            .filter(|record| {
                matches!(
                    record.status,
                    TransferStatus::Running | TransferStatus::Paused
                )
            })
            .count();
        let available = max_concurrent.saturating_sub(active);
        let mut queued: Vec<(u64, String)> = self
            .records
            .values()
            .filter(|record| record.status == TransferStatus::Queued)
            .map(|record| (record.sequence, record.id.clone()))
            .collect();
        queued.sort_by_key(|(sequence, _)| *sequence);
        let queued: Vec<String> = queued
            .into_iter()
            .take(available)
            .map(|(_, id)| id)
            .collect();
        queued.iter().map(|id| self.start(id)).collect()
    }

    pub fn start(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Queued])?;
        record.attempts = record.attempts.checked_add(1).ok_or_else(|| {
            CoreError::new(
                CoreErrorCode::RetryExhausted,
                "Transfer attempt counter exhausted",
            )
        })?;
        record.status = TransferStatus::Running;
        Ok(record.clone())
    }

    pub fn update_progress(
        &mut self,
        id: &str,
        transferred_bytes: u64,
    ) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Running])?;
        if transferred_bytes < record.transferred_bytes || transferred_bytes > record.total_bytes {
            return Err(invalid_transfer(
                "Transfer progress must be monotonic and within total size",
            ));
        }
        record.transferred_bytes = transferred_bytes;
        Ok(record.clone())
    }

    pub fn complete(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Running])?;
        if record.transferred_bytes != record.total_bytes {
            return Err(invalid_transfer(
                "Transfer cannot complete before all bytes are received",
            ));
        }
        record.status = TransferStatus::Completed;
        Ok(record.clone())
    }

    pub fn fail(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Running])?;
        record.status = TransferStatus::Failed;
        Ok(record.clone())
    }

    pub fn retry(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let max_attempts = self.max_attempts;
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Failed])?;
        if record.attempts >= max_attempts {
            return Err(CoreError::new(
                CoreErrorCode::RetryExhausted,
                "Transfer retry limit reached",
            ));
        }
        record.status = TransferStatus::Queued;
        Ok(record.clone())
    }

    /// Marks transfers left active by a previous process as failed.
    ///
    /// This is deliberately conservative: a local checkpoint is not proof that
    /// the remote transport accepted those bytes. Callers must reconcile with
    /// an authoritative adapter offset before using recover_running to requeue.
    /// Repeated calls are idempotent because only Running and Paused records match.
    pub fn recover_interrupted(&mut self) -> Vec<TransferRecord> {
        let interrupted_ids: Vec<String> = self
            .records
            .values()
            .filter(|record| {
                matches!(
                    record.status,
                    TransferStatus::Running | TransferStatus::Paused
                )
            })
            .map(|record| record.id.clone())
            .collect();

        interrupted_ids
            .iter()
            .filter_map(|id| {
                let record = self.records.get_mut(id)?;
                record.status = TransferStatus::Failed;
                record.transferred_bytes = 0;
                Some(record.clone())
            })
            .collect()
    }

    /// Reconciles a transfer that was running when the process stopped.
    ///
    /// The confirmed offset must come from the transport adapter's authoritative
    /// remote/local durable-offset reconciliation, never from the stale checkpoint
    /// alone. It may be lower than checkpointed progress. Exhausted transfers
    /// become Failed instead of being requeued.
    pub fn recover_running(
        &mut self,
        id: &str,
        server_confirmed_bytes: u64,
    ) -> CoreResult<TransferRecord> {
        let max_attempts = self.max_attempts;
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Running, TransferStatus::Failed])?;
        if server_confirmed_bytes > record.total_bytes {
            return Err(invalid_transfer(
                "Reconciled transfer progress exceeds total size",
            ));
        }

        record.transferred_bytes = server_confirmed_bytes;
        record.status = if record.attempts < max_attempts {
            TransferStatus::Queued
        } else {
            TransferStatus::Failed
        };
        Ok(record.clone())
    }

    pub fn pause(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Running])?;
        record.status = TransferStatus::Paused;
        Ok(record.clone())
    }

    pub fn resume(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Paused])?;
        record.status = TransferStatus::Running;
        Ok(record.clone())
    }

    pub fn cancel(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        if record.status.is_terminal() {
            return Err(invalid_transfer("Terminal transfer cannot be cancelled"));
        }
        record.status = TransferStatus::Cancelled;
        Ok(record.clone())
    }

    pub fn to_snapshot(&self) -> TransferQueueSnapshot {
        let mut records: Vec<_> = self.records.values().cloned().collect();
        records.sort_by_key(|record| record.sequence);
        TransferQueueSnapshot {
            schema_version: TRANSFER_CHECKPOINT_SCHEMA_VERSION,
            max_attempts: self.max_attempts,
            next_sequence: self.next_sequence,
            records,
        }
    }

    pub fn to_json(&self) -> CoreResult<String> {
        serde_json::to_string(&self.to_snapshot()).map_err(|_| invalid_checkpoint())
    }

    pub fn from_json(json: &str) -> CoreResult<Self> {
        if json.len() > MAX_TRANSFER_CHECKPOINT_BYTES {
            return Err(invalid_checkpoint());
        }
        let snapshot: TransferQueueSnapshot =
            serde_json::from_str(json).map_err(|_| invalid_checkpoint())?;
        Self::from_snapshot(snapshot)
    }

    pub fn from_snapshot(snapshot: TransferQueueSnapshot) -> CoreResult<Self> {
        if snapshot.schema_version != TRANSFER_CHECKPOINT_SCHEMA_VERSION
            || snapshot.max_attempts == 0
            || snapshot.next_sequence == 0
        {
            return Err(invalid_checkpoint());
        }

        let mut records = BTreeMap::new();
        let mut sequences = BTreeSet::new();
        let mut max_sequence = 0;

        for record in snapshot.records {
            if record.id.trim().is_empty()
                || record.total_bytes == 0
                || record.transferred_bytes > record.total_bytes
                || record.attempts > snapshot.max_attempts
                || record.sequence == 0
                || !sequences.insert(record.sequence)
                || records.contains_key(&record.id)
                || !valid_checkpoint_status(&record, snapshot.max_attempts)
            {
                return Err(invalid_checkpoint());
            }
            max_sequence = max_sequence.max(record.sequence);
            records.insert(record.id.clone(), record);
        }

        if snapshot.next_sequence <= max_sequence {
            return Err(invalid_checkpoint());
        }

        Ok(Self {
            records,
            max_attempts: snapshot.max_attempts,
            next_sequence: snapshot.next_sequence,
        })
    }

    fn record_mut(&mut self, id: &str) -> CoreResult<&mut TransferRecord> {
        self.records.get_mut(id).ok_or_else(|| {
            CoreError::new(CoreErrorCode::TransferNotFound, "Transfer does not exist")
        })
    }
}

fn valid_checkpoint_status(record: &TransferRecord, max_attempts: u32) -> bool {
    match record.status {
        TransferStatus::Queued => record.attempts < max_attempts,
        TransferStatus::Running | TransferStatus::Paused | TransferStatus::Failed => {
            record.attempts > 0
        }
        TransferStatus::Completed => {
            record.attempts > 0 && record.transferred_bytes == record.total_bytes
        }
        TransferStatus::Cancelled => true,
    }
}

fn require_status(record: &TransferRecord, allowed: &[TransferStatus]) -> CoreResult<()> {
    if allowed.contains(&record.status) {
        return Ok(());
    }
    Err(invalid_transfer(
        "Operation is not allowed in the current transfer state",
    ))
}

fn invalid_transfer(message: &'static str) -> CoreError {
    CoreError::new(CoreErrorCode::InvalidTransferState, message)
}

fn invalid_checkpoint() -> CoreError {
    CoreError::new(
        CoreErrorCode::InvalidCheckpoint,
        "Transfer checkpoint is invalid or unsupported",
    )
}
