use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{CoreError, CoreErrorCode, CoreResult};

const MAX_SAFE_JS_INTEGER: u64 = 9_007_199_254_740_991;

/// Telegram upload checkpoint compatible with UploadPartCheckpoint v1 in TypeScript.
/// Completed part indexes are sparse and zero-based; they are never collapsed into a byte offset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadPartCheckpoint {
    pub v: u32,
    pub file_id: String,
    pub total_parts: u64,
    pub part_bytes: u64,
    pub completed_parts: BTreeSet<u64>,
    pub content_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dc_id: Option<u32>,
    pub updated_at: u64,
}

/// Identity supplied by the upload adapter before a checkpoint can be resumed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PartCheckpointTarget {
    pub file_id: String,
    pub total_parts: u64,
    pub part_bytes: u64,
    pub content_sha256: String,
    pub owner_id: Option<String>,
    pub dc_id: Option<u32>,
}

impl UploadPartCheckpoint {
    pub fn new(
        target: &PartCheckpointTarget,
        completed_parts: impl IntoIterator<Item = u64>,
        updated_at: u64,
    ) -> CoreResult<Self> {
        let checkpoint = Self {
            v: 1,
            file_id: target.file_id.clone(),
            total_parts: target.total_parts,
            part_bytes: target.part_bytes,
            completed_parts: completed_parts.into_iter().collect(),
            content_sha256: target.content_sha256.clone(),
            owner_id: target.owner_id.clone(),
            dc_id: target.dc_id,
            updated_at,
        };
        checkpoint.validate()?;
        Ok(checkpoint)
    }

    /// Rejects malformed identity, unsafe JS integer values, and out-of-range part indexes.
    pub fn validate(&self) -> CoreResult<()> {
        if self.v != 1
            || self.file_id.is_empty()
            || self.total_parts == 0
            || self.total_parts > MAX_SAFE_JS_INTEGER
            || self.part_bytes == 0
            || self.part_bytes > MAX_SAFE_JS_INTEGER
            || self.updated_at > MAX_SAFE_JS_INTEGER
            || self.content_sha256.len() != 64
            || !self
                .content_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            || self
                .completed_parts
                .iter()
                .any(|index| *index >= self.total_parts)
            || self.owner_id.as_ref().is_some_and(String::is_empty)
        {
            return Err(invalid_part_checkpoint());
        }
        Ok(())
    }

    /// Returns whether every identity field matches the requested upload.
    pub fn matches_target(&self, target: &PartCheckpointTarget) -> CoreResult<bool> {
        self.validate()?;
        Ok(self.file_id == target.file_id
            && self.total_parts == target.total_parts
            && self.part_bytes == target.part_bytes
            && self.content_sha256 == target.content_sha256
            && self.owner_id == target.owner_id
            && self.dc_id == target.dc_id)
    }

    /// Returns the sparse completed set only when every identity field matches.
    /// A mismatch is an empty resume set; callers must discard the old checkpoint.
    pub fn prepare_resume(&self, target: &PartCheckpointTarget) -> CoreResult<BTreeSet<u64>> {
        if !self.matches_target(target)? {
            return Ok(BTreeSet::new());
        }
        Ok(self.completed_parts.clone())
    }

    /// Emits the TypeScript v1 wire shape: camelCase fields, sorted unique indexes,
    /// and omitted optional ownerId/dcId fields when absent.
    pub fn to_json(&self) -> CoreResult<String> {
        self.validate()?;
        serde_json::to_string(self).map_err(|_| invalid_part_checkpoint())
    }

    pub fn from_json(json: &str) -> CoreResult<Self> {
        if json.len() > 16 * 1024 * 1024 {
            return Err(invalid_part_checkpoint());
        }
        let checkpoint: Self = serde_json::from_str(json).map_err(|_| invalid_part_checkpoint())?;
        checkpoint.validate()?;
        Ok(checkpoint)
    }
}

fn invalid_part_checkpoint() -> CoreError {
    CoreError::new(
        CoreErrorCode::InvalidCheckpoint,
        "Telegram upload part checkpoint is invalid or unsupported",
    )
}

/// Atomic, interprocess-coordinated storage for Telegram part checkpoints.
/// File naming matches the TypeScript store's SHA-256(fileId|ownerId|dcId) convention.
#[derive(Debug, Clone)]
pub struct UploadPartCheckpointStore {
    directory: PathBuf,
}

impl UploadPartCheckpointStore {
    pub fn new(directory: impl AsRef<Path>) -> Self {
        Self {
            directory: directory.as_ref().to_path_buf(),
        }
    }

    pub fn file_path_for(
        &self,
        file_id: &str,
        owner_id: Option<&str>,
        dc_id: Option<u32>,
    ) -> PathBuf {
        let scope = if owner_id.is_some() || dc_id.is_some() {
            format!(
                "{}|{}|{}",
                file_id,
                owner_id.unwrap_or(""),
                dc_id.map(|value| value.to_string()).unwrap_or_default()
            )
        } else {
            file_id.to_owned()
        };
        let digest = Sha256::digest(scope.as_bytes());
        self.directory.join(format!("{:x}.part-cp.json", digest))
    }

    pub fn save(&self, checkpoint: &UploadPartCheckpoint) -> CoreResult<()> {
        checkpoint.validate()?;
        fs::create_dir_all(&self.directory).map_err(storage_error)?;
        let path = self.file_path_for(
            &checkpoint.file_id,
            checkpoint.owner_id.as_deref(),
            checkpoint.dc_id,
        );
        let _lock = open_lock(&path, true)?;
        let payload = checkpoint.to_json()?;
        let mut temporary =
            tempfile::NamedTempFile::new_in(&self.directory).map_err(storage_error)?;
        temporary
            .write_all(payload.as_bytes())
            .map_err(storage_error)?;
        temporary.as_file().sync_all().map_err(storage_error)?;
        temporary
            .persist(&path)
            .map_err(|error| storage_error(error.error))?;
        sync_parent_directory(&self.directory)?;
        Ok(())
    }

    pub fn load(
        &self,
        file_id: &str,
        owner_id: Option<&str>,
        dc_id: Option<u32>,
    ) -> CoreResult<Option<UploadPartCheckpoint>> {
        let path = self.file_path_for(file_id, owner_id, dc_id);
        if !self.directory.exists() {
            return Ok(None);
        }
        let _lock = open_lock(&path, false)?;
        let payload = match fs::read_to_string(&path) {
            Ok(payload) => payload,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(storage_error(error)),
        };
        UploadPartCheckpoint::from_json(&payload).map(Some)
    }

    pub fn remove(
        &self,
        file_id: &str,
        owner_id: Option<&str>,
        dc_id: Option<u32>,
    ) -> CoreResult<()> {
        let path = self.file_path_for(file_id, owner_id, dc_id);
        if !self.directory.exists() {
            return Ok(());
        }
        let _lock = open_lock(&path, true)?;
        match fs::remove_file(&path) {
            Ok(()) => sync_parent_directory(&self.directory),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(storage_error(error)),
        }
    }
}

/// Stateful batching tracker equivalent to the TypeScript PartCheckpointTracker.
/// A part is recorded only after the protocol adapter confirms its RPC succeeded.
pub struct UploadPartCheckpointTracker {
    store: UploadPartCheckpointStore,
    target: PartCheckpointTarget,
    completed: BTreeSet<u64>,
    pending_since_flush: usize,
    flush_part_interval: usize,
    flush_time: Duration,
    last_flush: Instant,
}

impl UploadPartCheckpointTracker {
    pub fn new(
        store: UploadPartCheckpointStore,
        target: PartCheckpointTarget,
        completed_parts: impl IntoIterator<Item = u64>,
        flush_part_interval: usize,
        flush_time: Duration,
    ) -> CoreResult<Self> {
        if flush_part_interval == 0 || flush_time.is_zero() {
            return Err(invalid_part_checkpoint());
        }
        let completed: BTreeSet<u64> = completed_parts.into_iter().collect();
        if completed.iter().any(|index| *index >= target.total_parts) {
            return Err(invalid_part_checkpoint());
        }
        let _ = UploadPartCheckpoint::new(&target, completed.iter().copied(), 0)?;
        Ok(Self {
            store,
            target,
            completed,
            pending_since_flush: 0,
            flush_part_interval,
            flush_time,
            last_flush: Instant::now(),
        })
    }

    pub fn completed_parts(&self) -> &BTreeSet<u64> {
        &self.completed
    }

    pub fn mark_completed(&mut self, part_index: u64) -> CoreResult<()> {
        if part_index >= self.target.total_parts {
            return Err(invalid_part_checkpoint());
        }
        if self.completed.insert(part_index) {
            self.pending_since_flush += 1;
        }
        if self.pending_since_flush >= self.flush_part_interval
            || self.last_flush.elapsed() >= self.flush_time
        {
            self.flush()?;
        }
        Ok(())
    }

    pub fn flush(&mut self) -> CoreResult<()> {
        if self.pending_since_flush == 0 {
            return Ok(());
        }
        let checkpoint = UploadPartCheckpoint::new(
            &self.target,
            self.completed.iter().copied(),
            unix_time_ms(),
        )?;
        self.store.save(&checkpoint)?;
        self.pending_since_flush = 0;
        self.last_flush = Instant::now();
        Ok(())
    }

    pub fn finish(&mut self) -> CoreResult<()> {
        self.pending_since_flush = 0;
        self.store.remove(
            &self.target.file_id,
            self.target.owner_id.as_deref(),
            self.target.dc_id,
        )
    }
}

fn unix_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(MAX_SAFE_JS_INTEGER)) as u64
}

fn open_lock(path: &Path, exclusive: bool) -> CoreResult<File> {
    let mut lock_name = path.as_os_str().to_os_string();
    lock_name.push(".lock");
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(PathBuf::from(lock_name))
        .map_err(storage_error)?;
    if exclusive {
        FileExt::lock_exclusive(&lock).map_err(storage_error)?;
    } else {
        FileExt::lock_shared(&lock).map_err(storage_error)?;
    }
    Ok(lock)
}

fn sync_parent_directory(directory: &Path) -> CoreResult<()> {
    #[cfg(unix)]
    {
        File::open(directory)
            .and_then(|file| file.sync_all())
            .map_err(storage_error)
    }
    #[cfg(not(unix))]
    {
        let _ = directory;
        Ok(())
    }
}

fn storage_error(error: std::io::Error) -> CoreError {
    CoreError::new(
        CoreErrorCode::Internal,
        format!("Upload part checkpoint storage failed: {error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> PartCheckpointTarget {
        PartCheckpointTarget {
            file_id: "123456789".into(),
            total_parts: 8,
            part_bytes: 512 * 1024,
            content_sha256: "a".repeat(64),
            owner_id: Some("bot-42".into()),
            dc_id: Some(4),
        }
    }

    #[test]
    fn tracker_batches_confirmed_parts_and_flushes_sparse_indexes() {
        let directory = tempfile::tempdir().unwrap();
        let store = UploadPartCheckpointStore::new(directory.path());
        let target = target();
        let mut tracker = UploadPartCheckpointTracker::new(
            store.clone(),
            target.clone(),
            [],
            3,
            Duration::from_secs(60),
        )
        .unwrap();

        tracker.mark_completed(5).unwrap();
        tracker.mark_completed(1).unwrap();
        assert!(
            store
                .load(&target.file_id, target.owner_id.as_deref(), target.dc_id)
                .unwrap()
                .is_none()
        );
        tracker.mark_completed(3).unwrap();

        let checkpoint = store
            .load(&target.file_id, target.owner_id.as_deref(), target.dc_id)
            .unwrap()
            .unwrap();
        assert_eq!(checkpoint.completed_parts, BTreeSet::from([1, 3, 5]));
        assert_eq!(tracker.completed_parts(), &BTreeSet::from([1, 3, 5]));
    }

    #[test]
    fn tracker_flush_preserves_pending_parts_after_storage_failure_for_retry() {
        let directory = tempfile::tempdir().unwrap();
        let target = target();
        let store = UploadPartCheckpointStore::new(directory.path().join("not-a-directory"));
        fs::write(directory.path().join("not-a-directory"), b"file").unwrap();
        let mut tracker =
            UploadPartCheckpointTracker::new(store, target, [], 1, Duration::from_secs(60))
                .unwrap();

        assert!(tracker.mark_completed(2).is_err());
        assert_eq!(tracker.completed_parts(), &BTreeSet::from([2]));
        assert!(tracker.flush().is_err());
    }

    #[test]
    fn tracker_finish_removes_persisted_checkpoint() {
        let directory = tempfile::tempdir().unwrap();
        let store = UploadPartCheckpointStore::new(directory.path());
        let target = target();
        let mut tracker = UploadPartCheckpointTracker::new(
            store.clone(),
            target.clone(),
            [],
            1,
            Duration::from_secs(60),
        )
        .unwrap();
        tracker.mark_completed(4).unwrap();
        tracker.finish().unwrap();
        assert!(
            store
                .load(&target.file_id, target.owner_id.as_deref(), target.dc_id)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn atomic_store_round_trips_and_removes_scoped_checkpoint() {
        let directory = tempfile::tempdir().unwrap();
        let store = UploadPartCheckpointStore::new(directory.path());
        let checkpoint = UploadPartCheckpoint::new(&target(), [0, 3, 7], 100).unwrap();

        store.save(&checkpoint).unwrap();
        let updated = UploadPartCheckpoint::new(&target(), [1, 4, 7], 200).unwrap();
        store.save(&updated).unwrap();
        let loaded = store
            .load("123456789", Some("bot-42"), Some(4))
            .unwrap()
            .unwrap();
        assert_eq!(loaded, updated);

        store.remove("123456789", Some("bot-42"), Some(4)).unwrap();
        assert!(
            store
                .load("123456789", Some("bot-42"), Some(4))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn missing_store_directory_load_and_remove_are_noops() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("not-created");
        let store = UploadPartCheckpointStore::new(&missing);
        assert!(store.load("id", None, None).unwrap().is_none());
        store.remove("id", None, None).unwrap();
        assert!(!missing.exists());
    }

    #[test]
    fn store_uses_the_same_scoped_filename_as_typescript() {
        let directory = tempfile::tempdir().unwrap();
        let store = UploadPartCheckpointStore::new(directory.path());
        assert_eq!(
            store
                .file_path_for("123456789", Some("bot-42"), Some(4))
                .file_name()
                .unwrap(),
            "1190e5f8efbd070a88c4718d6f4a983f1bee135d7bc56f9c31ff736b9d4da26b.part-cp.json"
        );
    }

    #[test]
    fn matches_typescript_v1_fixture_and_preserves_sparse_out_of_order_parts() {
        let json = include_str!("../../../shared/telegram-upload-part-checkpoint-v1.json").trim();
        let checkpoint = UploadPartCheckpoint::from_json(json).unwrap();
        assert_eq!(checkpoint.completed_parts, BTreeSet::from([0, 3, 7]));
        assert_eq!(checkpoint.to_json().unwrap(), json);
    }

    #[test]
    fn resume_requires_all_identity_fields_to_match() {
        let checkpoint = UploadPartCheckpoint::new(&target(), [0, 2, 6], 100).unwrap();
        assert_eq!(
            checkpoint.prepare_resume(&target()).unwrap(),
            BTreeSet::from([0, 2, 6])
        );

        let mut changed = target();
        changed.dc_id = Some(5);
        assert!(checkpoint.prepare_resume(&changed).unwrap().is_empty());
        let mut changed = target();
        changed.owner_id = Some("other-bot".into());
        assert!(checkpoint.prepare_resume(&changed).unwrap().is_empty());
        let mut changed = target();
        changed.content_sha256 = "b".repeat(64);
        assert!(checkpoint.prepare_resume(&changed).unwrap().is_empty());
    }

    #[test]
    fn detects_identity_mismatch_even_when_no_parts_were_completed() {
        let checkpoint = UploadPartCheckpoint::new(&target(), [], 100).unwrap();
        let mut changed = target();
        changed.content_sha256 = "b".repeat(64);

        assert!(!checkpoint.matches_target(&changed).unwrap());
        assert!(checkpoint.prepare_resume(&changed).unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_part_indexes_and_identity() {
        let mut checkpoint = UploadPartCheckpoint::new(&target(), [0, 7], 100).unwrap();
        checkpoint.completed_parts.insert(8);
        assert_eq!(
            checkpoint.validate().unwrap_err().code,
            CoreErrorCode::InvalidCheckpoint
        );

        let mut checkpoint = UploadPartCheckpoint::new(&target(), [0], 100).unwrap();
        checkpoint.content_sha256 = "A".repeat(64);
        assert!(checkpoint.validate().is_err());
    }

    #[test]
    fn omits_optional_identity_fields_like_typescript_serializer() {
        let mut target = target();
        target.owner_id = None;
        target.dc_id = None;
        let checkpoint = UploadPartCheckpoint::new(&target, [2, 0, 2], 100).unwrap();
        let json = checkpoint.to_json().unwrap();
        assert!(json.contains("\"completedParts\":[0,2]"));
        assert!(!json.contains("ownerId"));
        assert!(!json.contains("dcId"));
    }
}
