use televault_core::{CoreErrorCode, CoreEventKind, CoreRuntime, RuntimeStatus};

#[tokio::test]
async fn runtime_starts_stopped_and_transitions_to_running() {
    let runtime = CoreRuntime::new();
    assert_eq!(runtime.status().await, RuntimeStatus::Stopped);
    runtime.start().await.expect("first start succeeds");
    assert_eq!(runtime.status().await, RuntimeStatus::Running);
}

#[tokio::test]
async fn runtime_rejects_duplicate_start_without_changing_state() {
    let runtime = CoreRuntime::new();
    runtime.start().await.expect("first start succeeds");
    let error = runtime
        .start()
        .await
        .expect_err("duplicate start is rejected");
    assert_eq!(error.code, CoreErrorCode::AlreadyRunning);
    assert_eq!(runtime.status().await, RuntimeStatus::Running);
}

#[tokio::test]
async fn runtime_stops_and_can_restart() {
    let runtime = CoreRuntime::new();
    runtime.start().await.expect("start succeeds");
    runtime.stop().await.expect("stop succeeds");
    assert_eq!(runtime.status().await, RuntimeStatus::Stopped);
    runtime.start().await.expect("restart succeeds");
}

#[tokio::test]
async fn runtime_rejects_stop_when_stopped() {
    let runtime = CoreRuntime::new();
    let error = runtime.stop().await.expect_err("stop is rejected");
    assert_eq!(error.code, CoreErrorCode::NotRunning);
    assert_eq!(runtime.status().await, RuntimeStatus::Stopped);
}

#[tokio::test]
async fn runtime_emits_ordered_start_and_stop_events() {
    let runtime = CoreRuntime::new();
    let mut events = runtime.subscribe();
    runtime.start().await.expect("start succeeds");
    runtime.stop().await.expect("stop succeeds");

    let started = events.try_recv().expect("started event");
    let stopped = events.try_recv().expect("stopped event");
    assert_eq!(started.kind, CoreEventKind::Started);
    assert_eq!(stopped.kind, CoreEventKind::Stopped);
    assert_eq!((started.sequence, stopped.sequence), (1, 2));
}

#[tokio::test]
async fn concurrent_start_requests_only_start_once() {
    let runtime = CoreRuntime::new();
    let (first, second) = tokio::join!(runtime.start(), runtime.start());
    assert_ne!(first.is_ok(), second.is_ok());
    let rejected = first
        .err()
        .or_else(|| second.err())
        .expect("one start is rejected");
    assert_eq!(rejected.code, CoreErrorCode::AlreadyRunning);
    assert_eq!(runtime.status().await, RuntimeStatus::Running);
}
