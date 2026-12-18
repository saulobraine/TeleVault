use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use fs2::FileExt;
use sha2::{Digest, Sha256};

use crate::{CoreError, CoreErrorCode, CoreResult, TransferQueue};

const FRAME_MAGIC: &[u8; 4] = b"TVCP";
const FRAME_HEADER_BYTES: usize = 8;
const CHECKSUM_BYTES: usize = 32;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_JOURNAL_BYTES: u64 = 256 * 1024 * 1024;
const DEFAULT_ROTATION_THRESHOLD_BYTES: u64 = 64 * 1024 * 1024;

/// Append-only checkpoint journal coordinated across processes by an advisory file lock.
///
/// Each committed frame is length-prefixed and checksummed. A torn final
/// frame is ignored during recovery; corruption in a complete frame is fatal.
pub struct TransferCheckpointStore {
    path: PathBuf,
    rotation_threshold_bytes: u64,
    writer: Mutex<()>,
}

impl TransferCheckpointStore {
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        Self::open_with_rotation_threshold(path, DEFAULT_ROTATION_THRESHOLD_BYTES)
    }

    /// Opens a journal with automatic atomic rotation at the configured size.
    /// The threshold is primarily configurable for tests and constrained deployments.
    pub fn open_with_rotation_threshold(
        path: impl AsRef<Path>,
        rotation_threshold_bytes: u64,
    ) -> CoreResult<Self> {
        if rotation_threshold_bytes == 0 || rotation_threshold_bytes > MAX_JOURNAL_BYTES {
            return Err(invalid_checkpoint());
        }
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(storage_error)?;
        }
        let _process_lock = open_process_lock(&path, true)?;
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(storage_error)?;
        Ok(Self {
            path,
            rotation_threshold_bytes,
            writer: Mutex::new(()),
        })
    }

    /// Appends a durable snapshot while holding the journal's interprocess lock.
    /// All readers and writers must use this store protocol.
    pub fn save(&self, queue: &TransferQueue) -> CoreResult<()> {
        let _process_lock = self.acquire_process_lock(true)?;
        let _guard = self.writer.lock().map_err(|_| storage_error_message())?;
        let (valid_len, _) = self.scan()?;
        let payload = queue.to_json()?.into_bytes();
        let frame = encode_frame(&payload)?;

        let new_len = valid_len
            .checked_add(frame.len() as u64)
            .ok_or_else(invalid_checkpoint)?;
        if new_len > MAX_JOURNAL_BYTES {
            return Err(invalid_checkpoint());
        }
        if new_len > self.rotation_threshold_bytes {
            self.replace_journal(&frame)?;
            return Ok(());
        }

        let mut file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&self.path)
            .map_err(storage_error)?;
        file.set_len(valid_len).map_err(storage_error)?;
        file.seek(SeekFrom::Start(valid_len))
            .map_err(storage_error)?;
        file.write_all(&frame).map_err(storage_error)?;
        file.sync_all().map_err(storage_error)?;
        sync_parent_directory(&self.path)?;
        Ok(())
    }

    /// Returns the most recent complete, validated snapshot, if one exists.
    pub fn load(&self) -> CoreResult<Option<TransferQueue>> {
        let _process_lock = self.acquire_process_lock(false)?;
        let _guard = self.writer.lock().map_err(|_| storage_error_message())?;
        self.scan().map(|(_, latest)| latest)
    }

    /// Atomically replaces the journal with its latest valid snapshot.
    /// A torn final frame is discarded; complete-frame corruption remains fatal.
    pub fn compact(&self) -> CoreResult<()> {
        let _process_lock = self.acquire_process_lock(true)?;
        let _guard = self.writer.lock().map_err(|_| storage_error_message())?;
        let (_, latest) = self.scan()?;
        let frame = match latest {
            Some(queue) => encode_frame(queue.to_json()?.as_bytes())?,
            None => Vec::new(),
        };
        self.replace_journal(&frame)
    }

    fn replace_journal(&self, frame: &[u8]) -> CoreResult<()> {
        let parent = self
            .path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(storage_error)?;
        temporary.write_all(frame).map_err(storage_error)?;
        temporary.as_file().sync_all().map_err(storage_error)?;
        temporary
            .persist(&self.path)
            .map_err(|error| storage_error(error.error))?;
        sync_parent_directory(&self.path)?;
        Ok(())
    }

    fn acquire_process_lock(&self, exclusive: bool) -> CoreResult<File> {
        open_process_lock(&self.path, exclusive)
    }

    fn scan(&self) -> CoreResult<(u64, Option<TransferQueue>)> {
        let mut file = match File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((0, None)),
            Err(error) => return Err(storage_error(error)),
        };
        let length = file.metadata().map_err(storage_error)?.len();
        if length > MAX_JOURNAL_BYTES {
            return Err(invalid_checkpoint());
        }

        let mut bytes = Vec::with_capacity(length as usize);
        file.read_to_end(&mut bytes).map_err(storage_error)?;
        let mut offset = 0usize;
        let mut latest = None;

        while offset < bytes.len() {
            let remaining = bytes.len() - offset;
            if remaining < FRAME_HEADER_BYTES {
                break;
            }
            if &bytes[offset..offset + 4] != FRAME_MAGIC {
                return Err(invalid_checkpoint());
            }
            let payload_len = u32::from_le_bytes(
                bytes[offset + 4..offset + 8]
                    .try_into()
                    .map_err(|_| invalid_checkpoint())?,
            ) as usize;
            if payload_len == 0 || payload_len > MAX_FRAME_BYTES {
                return Err(invalid_checkpoint());
            }
            let frame_len = FRAME_HEADER_BYTES
                .checked_add(payload_len)
                .and_then(|value| value.checked_add(CHECKSUM_BYTES))
                .ok_or_else(invalid_checkpoint)?;
            if remaining < frame_len {
                break;
            }

            let payload_start = offset + FRAME_HEADER_BYTES;
            let payload_end = payload_start + payload_len;
            let checksum_end = payload_end + CHECKSUM_BYTES;
            let payload = &bytes[payload_start..payload_end];
            let expected = Sha256::digest(payload);
            if expected.as_slice() != &bytes[payload_end..checksum_end] {
                return Err(invalid_checkpoint());
            }
            latest = Some(TransferQueue::from_json(
                std::str::from_utf8(payload).map_err(|_| invalid_checkpoint())?,
            )?);
            offset += frame_len;
        }

        Ok((offset as u64, latest))
    }
}

fn encode_frame(payload: &[u8]) -> CoreResult<Vec<u8>> {
    if payload.is_empty() || payload.len() > MAX_FRAME_BYTES {
        return Err(invalid_checkpoint());
    }
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len() + CHECKSUM_BYTES);
    frame.extend_from_slice(FRAME_MAGIC);
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(payload);
    frame.extend_from_slice(&Sha256::digest(payload));
    Ok(frame)
}

fn open_process_lock(path: &Path, exclusive: bool) -> CoreResult<File> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(lock_path(path))
        .map_err(storage_error)?;
    if exclusive {
        FileExt::lock_exclusive(&lock).map_err(storage_error)?;
    } else {
        FileExt::lock_shared(&lock).map_err(storage_error)?;
    }
    Ok(lock)
}

fn lock_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".lock");
    PathBuf::from(name)
}

fn invalid_checkpoint() -> CoreError {
    CoreError::new(
        CoreErrorCode::InvalidCheckpoint,
        "Transfer checkpoint journal is invalid or unsupported",
    )
}

fn storage_error(error: std::io::Error) -> CoreError {
    CoreError::new(
        CoreErrorCode::Internal,
        format!("Checkpoint storage failed: {error}"),
    )
}

fn storage_error_message() -> CoreError {
    CoreError::new(
        CoreErrorCode::Internal,
        "Checkpoint storage lock is poisoned",
    )
}

#[cfg(unix)]
fn sync_parent_directory(path: &Path) -> CoreResult<()> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(storage_error)
}

#[cfg(not(unix))]
fn sync_parent_directory(_path: &Path) -> CoreResult<()> {
    // Windows does not expose directory fsync through std; the file contents
    // and file metadata have already been flushed with sync_all().
    Ok(())
}
