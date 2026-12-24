use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use televault_core::{TransferCheckpointStore, TransferDirection, TransferQueue, TransferStatus};

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn cleanup(path: &PathBuf) {
    let _ = fs::remove_file(path);
    let mut lock_path = path.as_os_str().to_os_string();
    lock_path.push(".lock");
    let _ = fs::remove_file(lock_path);
}

fn temp_path() -> PathBuf {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "televault-checkpoint-{}-{id}.journal",
        std::process::id()
    ))
}

#[test]
fn empty_journal_has_no_recoverable_snapshot() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    assert!(store.load().unwrap().is_none());
    drop(store);
    cleanup(&path);
}

#[test]
fn journal_round_trip_and_append_preserve_latest_snapshot() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(3);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    store.save(&queue).unwrap();

    queue.start("upload").unwrap();
    queue.update_progress("upload", 40).unwrap();
    store.save(&queue).unwrap();

    let restored = store.load().unwrap().unwrap();
    let record = restored.get("upload").unwrap();
    assert_eq!(record.status, TransferStatus::Running);
    assert_eq!(record.transferred_bytes, 40);

    drop(store);
    cleanup(&path);
}

#[test]
fn journal_ignores_incomplete_tail_and_recovers_last_durable_snapshot() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("download", TransferDirection::Download, 80)
        .unwrap();
    store.save(&queue).unwrap();
    drop(store);

    let mut file = OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(&[b'T', b'V', b'C', b'P', 1, 0]).unwrap();
    file.sync_all().unwrap();
    drop(file);

    let store = TransferCheckpointStore::open(&path).unwrap();
    let restored = store.load().unwrap().unwrap();
    assert_eq!(restored.get("download").unwrap().transferred_bytes, 0);
    store.compact().unwrap();

    let mut updated = restored;
    updated.start("download").unwrap();
    updated.update_progress("download", 20).unwrap();
    store.save(&updated).unwrap();
    assert_eq!(
        store
            .load()
            .unwrap()
            .unwrap()
            .get("download")
            .unwrap()
            .transferred_bytes,
        20
    );

    drop(store);
    cleanup(&path);
}

#[test]
fn journal_recovers_and_truncates_each_kind_of_incomplete_final_frame() {
    for case in ["header", "payload", "checksum"] {
        let path = temp_path();
        let store = TransferCheckpointStore::open(&path).unwrap();
        let mut original = TransferQueue::new(2);
        original
            .enqueue("upload", TransferDirection::Upload, 100)
            .unwrap();
        store.save(&original).unwrap();
        drop(store);

        let complete_frame = fs::read(&path).unwrap();
        let payload_len = u32::from_le_bytes(complete_frame[4..8].try_into().unwrap()) as usize;
        let frame_header = 8usize;
        let torn = match case {
            "header" => complete_frame[..2].to_vec(),
            "payload" => complete_frame[..frame_header + payload_len / 2].to_vec(),
            "checksum" => complete_frame[..complete_frame.len() - 1].to_vec(),
            _ => unreachable!(),
        };
        assert!(torn.len() < complete_frame.len());

        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(&torn).unwrap();
        file.sync_all().unwrap();
        drop(file);

        let store = TransferCheckpointStore::open(&path).unwrap();
        assert_eq!(
            store
                .load()
                .unwrap()
                .unwrap()
                .get("upload")
                .unwrap()
                .transferred_bytes,
            0,
            "the last complete snapshot must survive a torn {case}"
        );

        let mut updated = original;
        updated.start("upload").unwrap();
        updated.update_progress("upload", 50).unwrap();
        store.save(&updated).unwrap();
        assert_eq!(
            store
                .load()
                .unwrap()
                .unwrap()
                .get("upload")
                .unwrap()
                .transferred_bytes,
            50,
            "the next save must truncate the torn {case} before appending"
        );

        store.compact().unwrap();
        assert_eq!(
            store
                .load()
                .unwrap()
                .unwrap()
                .get("upload")
                .unwrap()
                .transferred_bytes,
            50
        );
        drop(store);
        cleanup(&path);
    }
}

#[test]
fn journal_rejects_corruption_in_a_complete_record() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("item", TransferDirection::Upload, 10)
        .unwrap();
    store.save(&queue).unwrap();
    drop(store);

    let mut bytes = fs::read(&path).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x40;
    fs::write(&path, bytes).unwrap();

    let store = TransferCheckpointStore::open(&path).unwrap();
    assert!(store.load().is_err());

    drop(store);
    cleanup(&path);
}

#[test]
fn rotation_threshold_must_be_nonzero() {
    let path = temp_path();
    assert!(TransferCheckpointStore::open_with_rotation_threshold(&path, 0).is_err());
    cleanup(&path);
}

#[test]
fn save_rotates_journal_automatically_at_configured_threshold() {
    let path = temp_path();
    let store = TransferCheckpointStore::open_with_rotation_threshold(&path, 1_200).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload", TransferDirection::Upload, 1_000)
        .unwrap();
    queue.start("upload").unwrap();

    for progress in (1..=20).map(|step| step * 10) {
        queue.update_progress("upload", progress).unwrap();
        store.save(&queue).unwrap();
    }

    let bytes = fs::read(&path).unwrap();
    let frames = bytes.windows(4).filter(|window| *window == b"TVCP").count();
    assert!(frames < 20, "rotation should compact older snapshots");
    let restored = store.load().unwrap().unwrap();
    assert_eq!(restored.get("upload").unwrap().transferred_bytes, 200);
    drop(store);
    cleanup(&path);
}

#[test]
fn compaction_keeps_latest_snapshot_and_reduces_journal_size() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("upload", TransferDirection::Upload, 100)
        .unwrap();
    for progress in [0, 10, 20, 30, 40] {
        if progress > 0 {
            if progress == 10 {
                queue.start("upload").unwrap();
            }
            queue.update_progress("upload", progress).unwrap();
        }
        store.save(&queue).unwrap();
    }
    let before = fs::metadata(&path).unwrap().len();

    store.compact().unwrap();

    let after = fs::metadata(&path).unwrap().len();
    assert!(after < before);
    let restored = store.load().unwrap().unwrap();
    assert_eq!(restored.get("upload").unwrap().transferred_bytes, 40);
    drop(store);
    cleanup(&path);
}

#[test]
fn cross_process_writer_child() {
    let Ok(path) = std::env::var("TELEVAULT_CHECKPOINT_CHILD_PATH") else {
        return;
    };
    let id = std::env::var("TELEVAULT_CHECKPOINT_CHILD_ID").unwrap();
    let store = TransferCheckpointStore::open(path).unwrap();
    let mut queue = TransferQueue::new(2);
    queue.enqueue(&id, TransferDirection::Upload, 100).unwrap();
    queue.start(&id).unwrap();
    for progress in 1..=100 {
        queue.update_progress(&id, progress).unwrap();
        store.save(&queue).unwrap();
    }
}

#[test]
fn opening_while_compacting_never_creates_an_empty_replacement_journal() {
    let path = temp_path();
    let store = std::sync::Arc::new(TransferCheckpointStore::open(&path).unwrap());
    let mut queue = TransferQueue::new(2);
    queue
        .enqueue("stable", TransferDirection::Upload, 100)
        .unwrap();
    store.save(&queue).unwrap();

    let compact_store = store.clone();
    let compact_path = path.clone();
    let compactor = std::thread::spawn(move || {
        for _ in 0..250 {
            compact_store.compact().unwrap();
        }
    });
    let opener = std::thread::spawn(move || {
        for _ in 0..250 {
            let opened = TransferCheckpointStore::open(&compact_path).unwrap();
            assert!(opened.load().unwrap().is_some());
        }
    });
    compactor.join().unwrap();
    opener.join().unwrap();

    assert!(store.load().unwrap().unwrap().get("stable").is_some());
    drop(store);
    cleanup(&path);
}

#[test]
fn separate_processes_serialize_writes_to_the_same_journal() {
    let path = temp_path();
    let executable = std::env::current_exe().unwrap();
    let mut children = Vec::new();
    for id in ["process-a", "process-b"] {
        children.push(
            std::process::Command::new(&executable)
                .args(["--exact", "cross_process_writer_child", "--nocapture"])
                .env("TELEVAULT_CHECKPOINT_CHILD_PATH", &path)
                .env("TELEVAULT_CHECKPOINT_CHILD_ID", id)
                .spawn()
                .unwrap(),
        );
    }
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }

    let bytes = fs::read(&path).unwrap();
    let frames = bytes.windows(4).filter(|window| *window == b"TVCP").count();
    assert_eq!(frames, 200);
    let store = TransferCheckpointStore::open(&path).unwrap();
    assert!(store.load().unwrap().is_some());
    drop(store);
    cleanup(&path);
}

#[test]
fn independent_store_instances_serialize_concurrent_writers() {
    let path = temp_path();
    let first = std::sync::Arc::new(TransferCheckpointStore::open(&path).unwrap());
    let second = std::sync::Arc::new(TransferCheckpointStore::open(&path).unwrap());
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let mut workers = Vec::new();

    for (store, id) in [(first.clone(), "first"), (second.clone(), "second")] {
        let barrier = barrier.clone();
        workers.push(std::thread::spawn(move || {
            let mut queue = TransferQueue::new(2);
            queue.enqueue(id, TransferDirection::Upload, 100).unwrap();
            queue.start(id).unwrap();
            barrier.wait();
            for progress in (1..=20).map(|step| step * 5) {
                queue.update_progress(id, progress).unwrap();
                store.save(&queue).unwrap();
            }
        }));
    }

    barrier.wait();
    for worker in workers {
        worker.join().unwrap();
    }

    let restored = first.load().unwrap().unwrap();
    assert!(restored.get("first").is_some() || restored.get("second").is_some());
    assert!(fs::metadata(&path).unwrap().len() > 0);
    drop(first);
    drop(second);
    cleanup(&path);
}

#[test]
fn save_and_compact_preserve_a_complete_corrupt_tail_for_diagnosis() {
    let path = temp_path();
    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut original = TransferQueue::new(2);
    original
        .enqueue("stable", TransferDirection::Upload, 100)
        .unwrap();
    store.save(&original).unwrap();

    original.start("stable").unwrap();
    original.update_progress("stable", 40).unwrap();
    store.save(&original).unwrap();
    drop(store);

    let mut bytes = fs::read(&path).unwrap();
    let last = bytes.len() - 1;
    bytes[last] ^= 0x20;
    fs::write(&path, &bytes).unwrap();
    let corrupted = fs::read(&path).unwrap();

    let store = TransferCheckpointStore::open(&path).unwrap();
    let mut newer = original;
    newer.update_progress("stable", 80).unwrap();
    assert!(store.save(&newer).is_err());
    assert_eq!(fs::read(&path).unwrap(), corrupted);

    assert!(store.compact().is_err());
    assert_eq!(fs::read(&path).unwrap(), corrupted);

    drop(store);
    cleanup(&path);
}
