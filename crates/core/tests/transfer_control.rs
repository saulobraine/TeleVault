use televault_core::TransferControl;

#[tokio::test]
async fn control_waits_while_paused_and_resumes_cooperatively() {
    let control = TransferControl::new();
    control.pause().unwrap();

    let waiter = {
        let control = control.clone();
        tokio::spawn(async move { control.wait_until_running().await })
    };

    tokio::task::yield_now().await;
    assert!(!waiter.is_finished());

    control.resume().unwrap();
    waiter.await.unwrap().unwrap();
}

#[tokio::test]
async fn cancellation_wakes_paused_workers_and_is_terminal() {
    let control = TransferControl::new();
    control.pause().unwrap();

    let waiter = {
        let control = control.clone();
        tokio::spawn(async move { control.wait_until_running().await })
    };

    tokio::task::yield_now().await;
    control.cancel().unwrap();

    assert_eq!(
        waiter.await.unwrap().unwrap_err().code.to_string(),
        "TRANSFER_CANCELLED"
    );
    assert!(control.is_cancelled());
    assert!(control.resume().is_err());
    assert!(control.pause().is_err());
}

#[tokio::test]
async fn repeated_pause_and_resume_are_idempotent() {
    let control = TransferControl::new();
    control.pause().unwrap();
    control.pause().unwrap();
    control.resume().unwrap();
    control.resume().unwrap();
    control.wait_until_running().await.unwrap();
}
