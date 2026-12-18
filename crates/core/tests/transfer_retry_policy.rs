use std::time::Duration;

use televault_core::TransferRetryPolicy;

#[test]
fn retry_policy_uses_exponential_backoff_and_caps_the_delay() {
    let policy = TransferRetryPolicy::new(250, 1_000, 2).unwrap();

    assert_eq!(policy.delay_for_retry(1), Duration::from_millis(250));
    assert_eq!(policy.delay_for_retry(2), Duration::from_millis(500));
    assert_eq!(policy.delay_for_retry(3), Duration::from_millis(1_000));
    assert_eq!(policy.delay_for_retry(4), Duration::from_millis(1_000));
}

#[test]
fn retry_policy_rejects_invalid_bounds_and_multiplier() {
    assert!(TransferRetryPolicy::new(0, 1_000, 2).is_err());
    assert!(TransferRetryPolicy::new(1_000, 500, 2).is_err());
    assert!(TransferRetryPolicy::new(250, 1_000, 0).is_err());
}

#[test]
fn retry_policy_saturates_for_large_retry_numbers() {
    let policy = TransferRetryPolicy::new(100, 10_000, 3).unwrap();

    assert_eq!(
        policy.delay_for_retry(u32::MAX),
        Duration::from_millis(10_000)
    );
}
