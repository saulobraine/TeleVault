//! Stable, platform-independent contracts for the TeleVault Rust core.

pub mod checkpoint_store;
pub mod crypto;
pub mod error;
pub mod event;
pub mod index_crypto;
pub mod key_export;
pub mod runtime;
pub mod transfer;
pub mod transfer_control;
pub mod transfer_executor;
pub mod transfer_protocol;
pub mod upload_part_checkpoint;

pub use upload_part_checkpoint::{
    PartCheckpointTarget, UploadPartCheckpoint, UploadPartCheckpointStore,
    UploadPartCheckpointTracker,
};

pub use checkpoint_store::TransferCheckpointStore;
pub use error::{CoreError, CoreErrorCode, CoreResult};
pub use event::{CoreEvent, CoreEventKind};
pub use runtime::{CoreRuntime, RuntimeStatus};
pub use transfer::{
    TransferDirection, TransferQueue, TransferQueueSnapshot, TransferRecord, TransferRetryPolicy,
    TransferStatus,
};
pub use transfer_control::TransferControl;
pub use transfer_executor::{
    TransferExecutor, TransferFailure, TransferProgress, TransferTransport,
};
pub use transfer_protocol::{TelegramUploadContext, TransferProtocolContext};
pub use zeroize::Zeroizing;
