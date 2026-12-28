use std::collections::BTreeSet;
use std::process::{Child, Command};
use std::thread;
use std::time::Duration;

use televault_core::{PartCheckpointTarget, UploadPartCheckpoint, UploadPartCheckpointStore};

fn target() -> PartCheckpointTarget {
    PartCheckpointTarget {
        file_id: "shared-cross-process-file".into(),
        total_parts: 8,
        part_bytes: 64,
        content_sha256: "d".repeat(64),
        owner_id: Some("shared-owner".into()),
        dc_id: Some(3),
    }
}

#[test]
fn cross_process_part_checkpoint_writer_child() {
    let (Ok(directory), Ok(part_index)) = (
        std::env::var("TELEVAULT_PART_CHECKPOINT_CHILD_DIR"),
        std::env::var("TELEVAULT_PART_CHECKPOINT_CHILD_INDEX"),
    ) else {
        return;
    };
    let part_index: u64 = part_index.parse().unwrap();
    let store = UploadPartCheckpointStore::new(directory);
    let target = target();

    for updated_at in 1..=100 {
        let checkpoint = UploadPartCheckpoint::new(&target, [part_index], updated_at).unwrap();
        store.save(&checkpoint).unwrap();
    }
}

#[test]
fn separate_processes_atomically_replace_the_same_part_checkpoint() {
    let directory = tempfile::tempdir().unwrap();
    let store = UploadPartCheckpointStore::new(directory.path());
    let executable = std::env::current_exe().unwrap();
    let mut children: Vec<Child> = [0u64, 7]
        .into_iter()
        .map(|part_index| {
            Command::new(&executable)
                .args([
                    "--exact",
                    "cross_process_part_checkpoint_writer_child",
                    "--nocapture",
                ])
                .env("TELEVAULT_PART_CHECKPOINT_CHILD_DIR", directory.path())
                .env(
                    "TELEVAULT_PART_CHECKPOINT_CHILD_INDEX",
                    part_index.to_string(),
                )
                .spawn()
                .unwrap()
        })
        .collect();

    loop {
        if let Some(checkpoint) = store
            .load(
                &target().file_id,
                target().owner_id.as_deref(),
                target().dc_id,
            )
            .unwrap()
        {
            assert!(
                checkpoint.completed_parts == BTreeSet::from([0])
                    || checkpoint.completed_parts == BTreeSet::from([7])
            );
        }

        let mut running = false;
        for child in &mut children {
            match child.try_wait().unwrap() {
                Some(status) => assert!(status.success()),
                None => running = true,
            }
        }
        if !running {
            break;
        }
        thread::sleep(Duration::from_millis(2));
    }

    let checkpoint = store
        .load(
            &target().file_id,
            target().owner_id.as_deref(),
            target().dc_id,
        )
        .unwrap()
        .unwrap();
    assert!(
        checkpoint.completed_parts == BTreeSet::from([0])
            || checkpoint.completed_parts == BTreeSet::from([7])
    );
}
