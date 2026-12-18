use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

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
    pub prefix_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dc_id: Option<u32>,
    pub updated_at: u64,
}

/// Identity supplied by the upload adapter before a checkpoint can be resumed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartCheckpointTarget {
    pub file_id: String,
    pub total_parts: u64,
    pub part_bytes: u64,
    pub prefix_sha256: String,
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
            prefix_sha256: target.prefix_sha256.clone(),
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
            || self.prefix_sha256.len() != 64
            || !self
                .prefix_sha256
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

    /// Returns the sparse completed set only when every identity field matches.
    /// A mismatch is an empty resume set; callers must discard the old checkpoint.
    pub fn prepare_resume(&self, target: &PartCheckpointTarget) -> CoreResult<BTreeSet<u64>> {
        self.validate()?;
        if self.file_id != target.file_id
            || self.total_parts != target.total_parts
            || self.part_bytes != target.part_bytes
            || self.prefix_sha256 != target.prefix_sha256
            || self.owner_id != target.owner_id
            || self.dc_id != target.dc_id
        {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> PartCheckpointTarget {
        PartCheckpointTarget {
            file_id: "123456789".into(),
            total_parts: 8,
            part_bytes: 512 * 1024,
            prefix_sha256: "a".repeat(64),
            owner_id: Some("bot-42".into()),
            dc_id: Some(4),
        }
    }

    #[test]
    fn matches_typescript_v1_fixture_and_preserves_sparse_out_of_order_parts() {
        let json = r#"{"v":1,"fileId":"123456789","totalParts":8,"partBytes":524288,"completedParts":[0,3,7],"prefixSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","ownerId":"bot-42","dcId":4,"updatedAt":1730000000000}"#;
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
        changed.prefix_sha256 = "b".repeat(64);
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
        checkpoint.prefix_sha256 = "A".repeat(64);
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
