// Audit, key-import, drive-listing, and upload-queue renderer types.

interface AuditMeta {
  chunkId?: string;
  algorithm?: string;
  chunkSize?: number;
  mac?: string;
  nonce?: string;
}

interface AuditEventRaw {
  id?: string | number;
  timestamp?: number;
  ts?: number;
  level?: string;
  category?: string;
  type?: string;
  message?: string;
  detail?: string;
  eventHash?: string;
  hash?: string;
  prevHash?: string;
  hmac?: string;
  metadata?: AuditMeta;
  meta?: AuditMeta;
  verified?: boolean;
}

interface NormalizedAuditEvent {
  id: string;
  ts: number;
  level: string;
  category: string;
  detail: string;
  hash: string;
  prevHash: string;
  hmac: string;
  meta: AuditMeta;
  verified: boolean;
}

interface AuditEventsResponse {
  events?: AuditEventRaw[];
  metrics?: AuditMetrics;
}

interface AuditQueryPayload {
  limit: number;
  type?: string;
  category?: string;
  level?: string;
  query?: string;
  search?: string;
}

interface AuditVerifyResult {
  ok?: boolean;
  valid?: boolean;
  checked?: number;
  total?: number;
  checkedAt?: number;
  id?: string | number;
}

interface AuditExportResult {
  cancelled?: boolean;
  fileName?: string;
  count?: number;
}

interface KeyImportIds {
  cardId: string;
  openBtnId: string;
  boxId: string;
  inputId: string;
  confirmBtnId: string;
  cancelBtnId: string;
  rememberChkId: string;
}

interface DriveEntry {
  name: string;
  path: string;
  type: string;
  size: number;
  mtime: number | null;
  /** Opaque SHA-256 revision for thumbnail cache invalidation; excludes key material. */
  thumbnailVersion?: string;
  itemCount?: number;
  cached?: boolean;
  /** CfApi visual sync state (folder-status.ts); absent outside CfApi mode. */
  state?: 'online-only' | 'hydrated' | 'pinned' | 'syncing' | 'pending' | 'error' | 'conflict' | 'ignored';
  sha256?: string;
  cipher?: string;
  category?: string;
}

interface DriveListing {
  path: string;
  entries: DriveEntry[];
}

interface UploadQueueInputItem {
  localPath: string;
  remotePath: string;
}

interface UploadQueueResult {
  ok?: boolean;
  uploaded: number;
  failed?: string[];
  errors?: string[];
}
