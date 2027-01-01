// Shared renderer types. Global script (no import/export): every `renderer/**/*.ts`
// file merges into the global `TeleVaultUI` namespace declared in the modules.

interface ApiEnvelope<T> {
  ok?: boolean;
  data?: T;
  error?: string;
}

type ConnectionStatus =
  | 'desconectado'
  | 'aguardando-qr'
  | 'aguardando-codigo'
  | 'aguardando-senha'
  | 'reconectando'
  | 'conectado'
  | 'montado';

type VaultStatus = 'sem-cofre' | 'bloqueado' | 'desbloqueado';

interface BrandState {
  appName: string;
  tagline: string;
  channelTitle: string;
  volumeLabel: string;
  appVersion?: string;
}

interface VaultState {
  status: VaultStatus;
  configured?: boolean;
  unlocked?: boolean;
  remembered: boolean;
  canRemember: boolean;
  remoteLocked: boolean;
}

interface UserState {
  id?: string | number;
  name?: string;
  phone?: string;
  photoDataUrl?: string | null;
}

interface CategoryCounts {
  fotos?: number;
  videos?: number;
  audio?: number;
  docs?: number;
  binarios?: number;
  outros?: number;
}

interface TelemetryState {
  clientId?: string;
  dcId?: number | null;
  dcLabel?: string;
  pingMs?: number | null;
  indexItemsCount?: number;
  maxFolderDepth?: number;
  cacheFreeBytes?: number | null;
  cacheTotalBytes?: number | null;
  cacheUsedBytes?: number;
  cacheMaxBytes?: number;
  ramBytes?: number;
  transferSpeedBps?: number;
  pendingSyncCount?: number;
  queuedUploads?: number;
  blockSizeBytes?: number;
  sessionStartedAt?: number;
  categories?: CategoryCounts;
}

interface StatsState {
  bytes: number;
  files: number;
  dirs: number;
}

type UpdateState = 'idle' | 'checking' | 'downloading' | 'downloaded' | 'error' | 'unavailable' | 'disabled';

interface UpdateStatusState {
  state: UpdateState;
  version?: string | null;
  error?: string | null;
}

interface MountedInfo {
  letter: string;
  mode?: string;
  mountPath?: string;
}

interface ChannelInfo {
  title: string;
}

interface QrPayload {
  dataUrl: string;
  expires?: number;
}

interface TransferPartState {
  partIndex: number;
  totalParts?: number;
  plainSize?: number;
  doneBytes?: number;
  status: 'pending' | 'uploading' | 'downloading' | 'done' | 'error';
  msgId?: number;
  error?: string;
}

interface TransferActivityItem {
  id?: string | number;
  type?: string;
  name?: string;
  path?: string;
  done?: number;
  total?: number;
  started?: number | null;
  speedBps?: number;
  paused?: boolean;
  manualPaused?: boolean;
  queued?: boolean;
  phase?: string;
  direction?: string;
  hash?: string;
  sha256?: string;
  ts?: number | null;
  finishedAt?: number | null;
  doneFlag?: boolean;
  status?: string;
  error?: string;
  botName?: string;
  partsState?: TransferPartState[];
}

interface TransferSnapshot {
  id?: string | number;
  type: string;
  name: string;
  path: string;
  done: number;
  total: number;
  hash: string;
  started: number | null;
  phase?: string;
  error?: string;
  partsState?: TransferPartState[];
}

interface TransferHistoryEntry extends TransferSnapshot {
  ts: number | null;
  doneFlag: true;
}

interface IntegrityError {
  path?: string;
  msgId?: number;
  reason?: string;
}

interface IntegrityResult {
  ok: boolean;
  total?: number;
  checkedAt?: number;
  rootHash?: string;
  remoteChecked?: boolean;
  errors?: IntegrityError[];
}

interface SyncProgress {
  conversa?: string;
  vistos?: number;
  novos?: number;
}

interface FolderInfo {
  chave: string;
  path: string;
  title?: string;
  off?: boolean;
  apagado?: boolean;
  arquivos?: number;
  bytes?: number;
  channelId?: string | number;
}

interface PendingFileItem {
  id: string;
  msgId?: number;
  peerKey?: string;
  conversa?: string;
  title?: string;
  name?: string;
  category?: string;
  size?: number;
  date?: number | null;
}

interface PendingFiles {
  totalFaltantes?: number;
  totalBytes?: number;
  itens?: PendingFileItem[];
  checkedAt?: number;
}

interface MergeConflictSideState {
  present: boolean;
  path?: string;
  nodeType?: 'file' | 'dir';
  size?: number;
  mtime?: number;
}

interface MergeConflictReviewState {
  path: string;
  kind: 'file' | 'dir' | 'meta';
  type: string;
  local: MergeConflictSideState;
  remote: MergeConflictSideState;
}

interface MergeReviewState {
  id: string;
  capturedAt: number;
  stale: boolean;
}

interface SyncState {
  rodando: boolean;
  progresso: SyncProgress | null;
  ultimo: number | null;
  marcadas: number;
  auto: boolean;
  pausado?: boolean;
  ultimaBusca?: number | null;
  pastas: FolderInfo[];
  pastasCanais?: boolean;
  faltantesSync: PendingFiles | null;
  /** Sanitized in-memory summary of blocked merge entries; never includes parts or keys. */
  mergeConflicts?: MergeConflictReviewState[] | null;
  /** Opaque review identity and local/base staleness; no fingerprints are exposed. */
  mergeReview?: MergeReviewState | null;
  /** Per-folder sync errors by folder chave (sync-folder-errors contract).
   *  Null/absent on old payloads and when no folder has an error. */
  errosPorPasta?: Record<string, FolderSyncErrorInfo> | null;
}

/** One folder sync error from syncInfo.errosPorPasta. `code` is a closed-union
 *  producer token the renderer never renders or switches on; `kind` and
 *  `retryable` carry explicit safe UI semantics; `message` is catalog text. */
interface FolderSyncErrorInfo {
  code: string;
  kind: 'conflict' | 'error';
  retryable: boolean;
  message: string;
  at?: number;
  count?: number;
}

interface ChatInfo {
  key: string;
  title: string;
  kind: string;
  ref: unknown;
  on?: boolean;
  criador?: boolean;
  jaSincronizada?: boolean;
}

interface ChatSelection {
  key: string;
  title: string;
  kind: string;
  ref: unknown;
  on: boolean | undefined;
}

interface PreviewCacheInfo {
  arquivos: number;
  bytes: number;
  limite?: number;
}

interface ThumbnailsInfo {
  ativo: boolean;
  rodando: boolean;
  feitos: number;
  total: number;
  atual: string | null;
  ligado: boolean;
}

interface AuditMetrics {
  disponivel?: boolean;
  fonte?: string;
  totalEventos?: number;
  verificados?: number;
  falhas?: number;
  warn?: number;
  rootHash?: string;
  sessionId?: string;
  total?: number;
  ok?: number;
  info?: number;
  err?: number;
}

interface RendererState {
  brand: BrandState;
  vault: VaultState;
  status: ConnectionStatus | string;
  semRede?: boolean;
  user?: UserState | null;
  hasApi?: boolean;
  apiId?: string;
  apiSource?: string | null;
  phone?: string;
  qr?: string | QrPayload | null;
  channel?: ChannelInfo | null;
  mounted?: MountedInfo | null;
  mounting?: boolean;
  mountMode?: string;
  syncRootPath?: string;
  letter?: string;
  cacheSizeGB?: number;
  transfersSimultaneas?: number;
  freeLetters?: string[];
  winfsp?: boolean;
  rclone?: boolean;
  partSizeMib?: number;
  stats: StatsState;
  telemetry: TelemetryState;
  audit?: AuditMetrics;
  integrity?: IntegrityResult | null;
  activity: TransferActivityItem[];
  transferHistory: TransferActivityItem[];
  log?: string[];
  dataDir?: string;
  sync?: SyncState;
  previas?: PreviewCacheInfo | null;
  miniaturas?: ThumbnailsInfo;
  updateStatus?: UpdateStatusState;
  appVersion?: string;
  winMaximized?: boolean;
}

interface LoginResult {
  needPassword?: boolean;
}

interface KeyImportPayload {
  remember?: boolean;
  filePath?: string;
  exportPassword?: string;
  cancel?: boolean;
}

interface KeyImportResult {
  cancelled?: boolean;
  needPassword?: boolean;
  filePath?: string;
}

interface ExportKeyResult {
  cancelled?: boolean;
  encrypted?: boolean;
  fileName?: string;
}

interface LogsExportResult {
  cancelled?: boolean;
  fileName?: string;
}

interface MaskedBotEntry {
  id: string;
  name: string;
  tokenMasked: string;
  hasToken: boolean;
  enabled: boolean;
  disabledReason?: string;
  disabledAt?: number;
  disabledSource?: 'manual' | 'automatic';
  healthStatus?: 'healthy' | 'limited' | 'validating' | 'unavailable' | 'invalid' | 'disabled';
  rateLimitedUntil?: number;
  inFlight?: number;
  floods?: number;
}

interface BotSubmitEntry {
  id: string;
  name: string;
  token: string;
  enabled: boolean;
}

interface OptionsPayload {
  autoMount?: boolean;
  autoStart?: boolean;
  miniaturas?: boolean;
  receberPreRelease?: boolean;
  atualizacaoAutomatica?: boolean;
  cacheSizeGB?: number;
  transfersSimultaneas?: number;
  tuning?: Record<string, unknown>;
  autoStartBloqueadoPeloWindows?: boolean;
  modoMontagem?: string;
  syncRootPath?: string;
  partSizeMib?: number;
  uploadLimitKibPerSec?: number;
  downloadLimitKibPerSec?: number;
  botTokenCount?: number;
  botTokensMasked?: string[];
  bots?: MaskedBotEntry[] | BotSubmitEntry[];
}

interface SaveOptionsResponse {
  autoStart?: boolean;
  autoStartBloqueadoPeloWindows?: boolean;
  tuning?: Record<string, unknown>;
  uploadLimitKibPerSec?: number;
  downloadLimitKibPerSec?: number;
  botTokenCount?: number;
  botTokensMasked?: string[];
  bots?: MaskedBotEntry[];
}

declare namespace TeleVaultLocalRoots {
  type DriveType = 'fixed' | 'removable' | 'network' | 'unknown';
  type RootMode = 'backup' | 'mirror';
  type RootState = 'idle' | 'scanning' | 'syncing' | 'paused' | 'disconnected' | 'error';

  interface DriveInfo {
    letter: string;
    rootPath: string;
    label: string;
    totalBytes: number;
    freeBytes: number;
    driveType: DriveType;
    isSystemDrive: boolean;
  }

  interface PickFolderResult {
    canceled: boolean;
    path?: string;
  }

  interface PreviewInput {
    localPath: string;
    mode: RootMode;
    displayName?: string;
    ignoreDevArtifacts?: boolean;
  }

  interface RootPreview {
    normalizedPath: string;
    isDrive: boolean;
    isSystemDrive: boolean;
    suggestedName: string;
    remotePath: string;
    exclusions: string[];
    warnings: string[];
    overlapWith?: string;
  }

  interface RootStatus {
    id: string;
    localPath: string;
    displayName: string;
    remotePath: string;
    mode: RootMode;
    isDrive: boolean;
    isSystemDrive: boolean;
    paused: boolean;
    ignoreDevArtifacts?: boolean;
    state: RootState;
    exclusions: string[];
    lastSyncAt?: number;
    pendingCount: number;
    error?: string;
  }

  interface AddRootInput {
    localPath: string;
    displayName?: string;
    mode: RootMode;
    ignoreDevArtifacts?: boolean;
    customExclusions?: string[];
  }

  interface RemoveRootResult {
    removed: boolean;
    deletedRemote: boolean;
  }
}