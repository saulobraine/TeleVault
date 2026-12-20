use std::fmt::{Display, Formatter};

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreErrorCode {
    AlreadyRunning,
    NotRunning,
    ShuttingDown,
    TransferNotFound,
    TransferConflict,
    InvalidTransferState,
    RetryExhausted,
    TransferCancelled,
    InvalidCheckpoint,
    ProgressBackpressure,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreError {
    pub code: CoreErrorCode,
    pub message: String,
}

impl CoreError {
    pub fn new(code: CoreErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl Display for CoreError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl Display for CoreErrorCode {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> std::fmt::Result {
        let value = match self {
            Self::AlreadyRunning => "ALREADY_RUNNING",
            Self::NotRunning => "NOT_RUNNING",
            Self::ShuttingDown => "SHUTTING_DOWN",
            Self::TransferNotFound => "TRANSFER_NOT_FOUND",
            Self::TransferConflict => "TRANSFER_CONFLICT",
            Self::InvalidTransferState => "INVALID_TRANSFER_STATE",
            Self::RetryExhausted => "RETRY_EXHAUSTED",
            Self::TransferCancelled => "TRANSFER_CANCELLED",
            Self::InvalidCheckpoint => "INVALID_CHECKPOINT",
            Self::ProgressBackpressure => "PROGRESS_BACKPRESSURE",
            Self::Internal => "INTERNAL",
        };
        formatter.write_str(value)
    }
}

impl std::error::Error for CoreError {}
