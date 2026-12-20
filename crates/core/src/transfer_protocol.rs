use crate::{
    CoreError, CoreErrorCode, CoreResult, PartCheckpointTarget, TransferDirection, TransferRecord,
    UploadPartCheckpoint,
};

/// Protocol-specific context for a Telegram file upload.
/// Kept separate from TransferRecord so the generic queue remains protocol agnostic.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TelegramUploadContext {
    pub checkpoint_target: PartCheckpointTarget,
    pub total_bytes: u64,
    /// Sparse parts confirmed by a prior attempt and validated against this upload identity.
    pub resumed_parts: std::collections::BTreeSet<u64>,
}

impl TelegramUploadContext {
    pub fn new(checkpoint_target: PartCheckpointTarget, total_bytes: u64) -> CoreResult<Self> {
        let context = Self {
            checkpoint_target,
            total_bytes,
            resumed_parts: std::collections::BTreeSet::new(),
        };
        context.validate()?;
        Ok(context)
    }

    pub fn with_resumed_parts(
        mut self,
        completed_parts: std::collections::BTreeSet<u64>,
    ) -> CoreResult<Self> {
        if completed_parts
            .iter()
            .any(|index| *index >= self.checkpoint_target.total_parts)
        {
            return Err(invalid_protocol_context());
        }
        self.resumed_parts = completed_parts;
        Ok(self)
    }

    pub fn validate(&self) -> CoreResult<()> {
        if self.total_bytes == 0 {
            return Err(invalid_protocol_context());
        }

        UploadPartCheckpoint::new(&self.checkpoint_target, [], 0)
            .map_err(|_| invalid_protocol_context())?;
        if self
            .resumed_parts
            .iter()
            .any(|index| *index >= self.checkpoint_target.total_parts)
        {
            return Err(invalid_protocol_context());
        }

        let expected_parts = self.total_bytes.div_ceil(self.checkpoint_target.part_bytes);
        if expected_parts != self.checkpoint_target.total_parts {
            return Err(invalid_protocol_context());
        }

        Ok(())
    }

    /// Ensures the protocol metadata belongs to this exact generic transfer.
    pub fn validate_for(&self, transfer: &TransferRecord) -> CoreResult<()> {
        self.validate()?;
        if transfer.direction != TransferDirection::Upload
            || transfer.total_bytes != self.total_bytes
        {
            return Err(invalid_protocol_context());
        }
        Ok(())
    }
}

/// Extensible protocol metadata passed beside, never embedded inside, TransferRecord.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(
    tag = "kind",
    content = "context",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum TransferProtocolContext {
    TelegramUpload(TelegramUploadContext),
}

impl TransferProtocolContext {
    pub fn validate_for(&self, transfer: &TransferRecord) -> CoreResult<()> {
        match self {
            Self::TelegramUpload(context) => context.validate_for(transfer),
        }
    }
}

fn invalid_protocol_context() -> CoreError {
    CoreError::new(
        CoreErrorCode::InvalidTransferState,
        "Transfer protocol context does not match the transfer",
    )
}
