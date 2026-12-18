use std::collections::BTreeMap;

use crate::{CoreError, CoreErrorCode, CoreResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferRecord {
    pub id: String,
    pub sequence: u64,
    pub direction: TransferDirection,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    pub attempts: u32,
    pub status: TransferStatus,
}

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

    pub fn start(&mut self, id: &str) -> CoreResult<TransferRecord> {
        let record = self.record_mut(id)?;
        require_status(record, &[TransferStatus::Queued])?;
        record.attempts += 1;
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

    fn record_mut(&mut self, id: &str) -> CoreResult<&mut TransferRecord> {
        self.records.get_mut(id).ok_or_else(|| {
            CoreError::new(CoreErrorCode::TransferNotFound, "Transfer does not exist")
        })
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
