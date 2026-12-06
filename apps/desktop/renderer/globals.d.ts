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

type UpdateState = 'idle' | 'checking' | 'downloading' | 'downloaded' | 'error' | 'unavailable';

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
  direction?: string;
  hash?: string;
  sha256?: string;
  ts?: number | null;
  finishedAt?: number | null;
  doneFlag?: boolean;
  status?: string;
  error?: string;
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
}

interface TransferHistoryEntry extends TransferSnapshot {
  ts: number | null;
  doneFlag: true;
}

interface IntegrityError {
  path?: string;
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

interface SyncState {
  rodando: boolean;
  progresso: SyncProgress | null;
  ultimo: number | null;
  marcadas: number;
  auto: boolean;
  ultimaBusca?: number | null;
  pastas: FolderInfo[];
  pastasCanais?: boolean;
  faltantesSync: PendingFiles | null;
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

interface OptionsPayload {
  autoMount?: boolean;
  autoStart?: boolean;
  miniaturas?: boolean;
  cacheSizeGB?: number;
  transfersSimultaneas?: number;
  tuning?: Record<string, unknown>;
  autoStartBloqueadoPeloWindows?: boolean;
  modoMontagem?: string;
  syncRootPath?: string;
  partSizeMib?: number;
}

interface SaveOptionsResponse {
  autoStart?: boolean;
  autoStartBloqueadoPeloWindows?: boolean;
  tuning?: Record<string, unknown>;
}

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
  itemCount?: number;
  cached?: boolean;
  sha256?: string;
  cipher?: string;
  category?: string;
}

interface DriveListing {
  path: string;
  entries: DriveEntry[];
}

interface RendererViewDeps {
  dom: TeleVaultUI.DomHelper;
  ipc: TeleVaultUI.IpcClient;
  toast: TeleVaultUI.ToastNotifier;
  store: TeleVaultUI.StateStore;
}

interface SimpleViewDeps {
  dom: TeleVaultUI.DomHelper;
  ipc: TeleVaultUI.IpcClient;
  toast: TeleVaultUI.ToastNotifier;
}

interface OptionsViewDeps {
  dom: TeleVaultUI.DomHelper;
  ipc: TeleVaultUI.IpcClient;
  toast: TeleVaultUI.ToastNotifier;
  onLogout?: () => void;
}

interface AppViews {
  brand: TeleVaultUI.BrandView;
  auth: TeleVaultUI.AuthView;
  vault: TeleVaultUI.VaultView;
  drive: TeleVaultUI.DriveView;
  transfers: TeleVaultUI.TransfersView;
  sync: TeleVaultUI.SyncView;
  options: TeleVaultUI.OptionsView;
  updates: TeleVaultUI.UpdatesView;
  logs: TeleVaultUI.LogsView;
  audit: TeleVaultUI.AuditView;
  files: TeleVaultUI.FilesView;
}

interface UploadQueueInputItem {
  localPath: string;
  remotePath: string;
}

interface UploadQueueResult {
  ok?: boolean;
  uploaded: number;
}

interface TeleVaultRendererApi {
  aoMudarEstado(callback: (state: RendererState) => void): void;
  estado(): Promise<ApiEnvelope<RendererState>>;
  letras(): Promise<ApiEnvelope<string[]>>;
  qrIniciar(): Promise<ApiEnvelope<unknown>>;
  qrCancelar(): unknown;
  stopReconnect(): unknown;
  abrirUnidade(): void;
  openDriveFile?(path: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  openDriveFolder?(path: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  limparPrevias?(): Promise<ApiEnvelope<unknown>>;
  sincronizar?(): Promise<ApiEnvelope<unknown>>;
  verificarIntegridade?(): Promise<ApiEnvelope<IntegrityResult>>;
  abrirDados(): void;
  winMinimize(): void;
  winMaximize(): void;
  winClose(): void;
  installUpdate(): unknown;
  vaultImportarChave(payload?: KeyImportPayload): Promise<ApiEnvelope<KeyImportResult>>;
  listarArquivos(dir?: string): Promise<ApiEnvelope<DriveListing>>;
  checkForUpdates(): Promise<ApiEnvelope<UpdateStatusState>>;
  pausarTransferencia(id: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  retomarTransferencia(id: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  cancelarTransferencia(id: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  fileContextAction?(payload: Record<string, unknown>): Promise<ApiEnvelope<{ ok?: boolean; message?: string }>>;
  nvmeCacheStats?(): Promise<ApiEnvelope<{ mode?: string; totalAllocatedBytes?: number; maxCacheBytes?: number; hydratedCount?: number }>>;
  nvmeCacheClear?(): Promise<ApiEnvelope<{ evictedCount?: number; freedBytes?: number; mode?: string }>>;
  clearNvmeCache?(): Promise<ApiEnvelope<unknown>>;
  retentarParteTransferencia?(id: string, partIndex: number): Promise<ApiEnvelope<{ ok?: boolean }>>;
  uploadArquivos?(items: UploadQueueInputItem[]): Promise<ApiEnvelope<UploadQueueResult>>;
  getPathForFile?(file: File): string;
}

interface TeleVaultExtraBridge {
  fileContextAction?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; message?: string }>;
  clearNvmeCache?: () => Promise<unknown>;
}

interface Window {
  api: TeleVaultRendererApi;
  televault?: TeleVaultExtraBridge;
}