use tokio::sync::watch;

use crate::{CoreError, CoreErrorCode, CoreResult};

#[derive(Debug, Clone, Copy, Default)]
struct ControlState {
    paused: bool,
    cancelled: bool,
}

/// Cloneable cooperative pause/cancellation signal for transfer workers.
#[derive(Debug, Clone)]
pub struct TransferControl {
    state: watch::Sender<ControlState>,
}

impl Default for TransferControl {
    fn default() -> Self {
        Self::new()
    }
}

impl TransferControl {
    pub fn new() -> Self {
        let (state, _) = watch::channel(ControlState::default());
        Self { state }
    }

    pub fn pause(&self) -> CoreResult<()> {
        self.update(|state| {
            if state.cancelled {
                return Err(cancelled_error());
            }
            state.paused = true;
            Ok(())
        })
    }

    pub fn resume(&self) -> CoreResult<()> {
        self.update(|state| {
            if state.cancelled {
                return Err(cancelled_error());
            }
            state.paused = false;
            Ok(())
        })
    }

    pub fn cancel(&self) -> CoreResult<()> {
        self.update(|state| {
            state.cancelled = true;
            state.paused = false;
            Ok(())
        })
    }

    pub fn is_cancelled(&self) -> bool {
        self.state.borrow().cancelled
    }

    /// Waits until cancellation is requested.
    pub async fn wait_for_cancellation(&self) -> CoreResult<()> {
        let mut receiver = self.state.subscribe();
        loop {
            if receiver.borrow_and_update().cancelled {
                return Ok(());
            }
            receiver.changed().await.map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Transfer control channel unexpectedly closed",
                )
            })?;
        }
    }

    /// Waits until resumed, or returns immediately with a typed cancellation error.
    pub async fn wait_until_running(&self) -> CoreResult<()> {
        let mut receiver = self.state.subscribe();
        loop {
            let current = *receiver.borrow_and_update();
            if current.cancelled {
                return Err(cancelled_error());
            }
            if !current.paused {
                return Ok(());
            }
            receiver.changed().await.map_err(|_| {
                CoreError::new(
                    CoreErrorCode::Internal,
                    "Transfer control channel unexpectedly closed",
                )
            })?;
        }
    }

    fn update(&self, update: impl FnOnce(&mut ControlState) -> CoreResult<()>) -> CoreResult<()> {
        let mut next = *self.state.borrow();
        update(&mut next)?;
        self.state.send_replace(next);
        Ok(())
    }
}

fn cancelled_error() -> CoreError {
    CoreError::new(CoreErrorCode::TransferCancelled, "Transfer was cancelled")
}
