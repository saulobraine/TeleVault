use tokio::sync::{Mutex, broadcast};

use crate::{CoreError, CoreErrorCode, CoreEvent, CoreEventKind, CoreResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeStatus {
    Stopped,
    Running,
    ShuttingDown,
}

struct RuntimeState {
    status: RuntimeStatus,
    sequence: u64,
}

pub struct CoreRuntime {
    state: Mutex<RuntimeState>,
    events: broadcast::Sender<CoreEvent>,
}

impl Default for CoreRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl CoreRuntime {
    pub fn new() -> Self {
        let (events, _) = broadcast::channel(32);
        Self {
            state: Mutex::new(RuntimeState {
                status: RuntimeStatus::Stopped,
                sequence: 0,
            }),
            events,
        }
    }

    pub async fn status(&self) -> RuntimeStatus {
        self.state.lock().await.status
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CoreEvent> {
        self.events.subscribe()
    }

    pub async fn start(&self) -> CoreResult<()> {
        let mut state = self.state.lock().await;
        if state.status == RuntimeStatus::Running {
            return Err(CoreError::new(
                CoreErrorCode::AlreadyRunning,
                "TeleVault Core is already running",
            ));
        }
        if state.status == RuntimeStatus::ShuttingDown {
            return Err(CoreError::new(
                CoreErrorCode::ShuttingDown,
                "TeleVault Core is shutting down",
            ));
        }

        state.sequence += 1;
        state.status = RuntimeStatus::Running;
        let event = CoreEvent {
            sequence: state.sequence,
            kind: CoreEventKind::Started,
        };
        let _ = self.events.send(event);
        Ok(())
    }

    // ponytail: this stage models lifecycle state/events only; cancellation and draining of migrated services are added with the first long-lived core worker.
    pub async fn stop(&self) -> CoreResult<()> {
        let mut state = self.state.lock().await;
        if state.status == RuntimeStatus::Stopped {
            return Err(CoreError::new(
                CoreErrorCode::NotRunning,
                "TeleVault Core is not running",
            ));
        }
        if state.status == RuntimeStatus::ShuttingDown {
            return Err(CoreError::new(
                CoreErrorCode::ShuttingDown,
                "TeleVault Core is already shutting down",
            ));
        }

        state.status = RuntimeStatus::ShuttingDown;
        state.sequence += 1;
        let event = CoreEvent {
            sequence: state.sequence,
            kind: CoreEventKind::Stopped,
        };
        state.status = RuntimeStatus::Stopped;
        let _ = self.events.send(event);
        Ok(())
    }
}
