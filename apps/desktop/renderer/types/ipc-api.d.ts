// Renderer view dependency contracts and preload Window API bridge.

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

type DriveSyncDirection = 'local-to-cloud' | 'cloud-to-local';
type DriveSyncScope = { kind: 'selected'; paths: string[] } | { kind: 'all' };
interface DriveSyncRequest { direction: DriveSyncDirection; scope: DriveSyncScope; hydrate?: boolean; dryRun?: boolean }
interface DriveSyncPlanItem {
  path: string;
  type: 'file' | 'dir' | 'unknown';
  status: 'upload-eligible' | 'download-placeholder-eligible' | 'hydrate-explicit-only' | 'unchanged' | 'conflict' | 'skipped-unknown' | 'vanished';
  reason: string;
  size: number | null;
}
interface DriveSyncDryRunItem {
  path: string;
  status: DriveSyncPlanItem['status'];
  reason: string;
}
interface DriveSyncDryRunResult { status: 'ready'; items: DriveSyncDryRunItem[] }
interface DriveSyncPreview {
  status: 'ready';
  planId: string;
  planRevision: number;
  expiresAt: number;
  direction: DriveSyncDirection;
  scope: DriveSyncScope;
  hydrate: boolean;
  eligibleItems: number;
  eligibleBytes: number;
  blockedByConflicts: boolean;
  plan: { items: DriveSyncPlanItem[]; indexRevision: number };
}
interface DriveSyncJobItem {
  path: string;
  direction: DriveSyncDirection;
  planStatus: DriveSyncPlanItem['status'];
  state: 'queued' | 'running' | 'retrying' | 'done' | 'placeholder-created' | 'unchanged' | 'conflict' | 'skipped-unknown' | 'vanished' | 'hydrate-explicit-only' | 'failed' | 'cancelled';
  reason: string;
  attempts: number;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
}
interface DriveSyncJobSnapshot {
  jobId: string;
  planId: string;
  planRevision: number;
  direction: DriveSyncDirection;
  scope: DriveSyncScope;
  state: 'queued' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'partial' | 'failed';
  createdAt: number;
  updatedAt: number;
  currentPath: string | null;
  totalItems: number;
  finishedItems: number;
  bytesDone: number;
  bytesTotal: number;
  stalePaths: string[];
  items: DriveSyncJobItem[];
  error?: string;
}

interface TeleVaultRendererApi {
  rendererStartupReady(): void;
  aoMudarEstado(callback: (state: RendererState) => void): void;
  aoAvisoPerfilAntigo(callback: (warning: { originalPath: string; dataPath: string; activeDataPath: string; message: string }) => void): void;
  aoAbrirArquivoNoTeleVault(callback: (relPath: string) => void): void;
  openLegacyProfileFolder(): Promise<ApiEnvelope<{ opened: boolean; error?: string }>>;
  estado(): Promise<ApiEnvelope<RendererState>>;
  letras(): Promise<ApiEnvelope<string[]>>;
  opcoes(): Promise<ApiEnvelope<OptionsPayload>>;
  salvarOpcoes(options: OptionsPayload): Promise<ApiEnvelope<SaveOptionsResponse>>;
  qrIniciar(): Promise<ApiEnvelope<unknown>>;
  qrCancelar(): unknown;
  stopReconnect(): unknown;
  abrirUnidade(): void;
  openGithubProfile(): Promise<ApiEnvelope<{ opened: boolean }>>;
  openTelegramTwoStepHelp(): Promise<ApiEnvelope<{ opened: boolean }>>;
  openDriveFile?(path: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  openDriveFolder?(path: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  limparPrevias?(): Promise<ApiEnvelope<unknown>>;
  sincronizar?(): Promise<ApiEnvelope<unknown>>;
  sincronizarFaltantes?(): Promise<ApiEnvelope<unknown>>;
  verificarIntegridade?(): Promise<ApiEnvelope<IntegrityResult>>;
  abrirDados(): void;
  winMinimize(): void;
  winMaximize(): void;
  winClose(): void;
  installUpdate(): unknown;
  vaultImportarChave(payload?: KeyImportPayload): Promise<ApiEnvelope<KeyImportResult>>;
  listarArquivos(dir?: string): Promise<ApiEnvelope<DriveListing>>;
  forceLocalCloudSync(): Promise<ApiEnvelope<{ status: 'completed' | 'busy' }>>;
  previewDriveSync(request: DriveSyncRequest): Promise<ApiEnvelope<DriveSyncPreview | DriveSyncDryRunResult | { status: 'busy' }>>;
  startDriveSyncJob(request: { planId: string; planRevision: number }): Promise<ApiEnvelope<{ status: 'started' | 'busy' | 'failed'; jobId?: string; error?: string; stalePaths?: string[] }>>;
  getDriveSyncJob(jobId: string): Promise<ApiEnvelope<DriveSyncJobSnapshot | null>>;
  cancelDriveSyncJob(jobId: string): Promise<ApiEnvelope<DriveSyncJobSnapshot | null>>;
  getFileThumbnail(path: string, requestId: string): Promise<ApiEnvelope<{ found: boolean; version?: string; dataUrl?: string; source?: string; reason?: string }>>;
  cancelFileThumbnail?(requestId: string): void;
  checkForUpdates(): Promise<ApiEnvelope<UpdateStatusState>>;
  pausarTransferencia(id: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  retomarTransferencia(id: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  cancelarTransferencia(id: string): Promise<ApiEnvelope<{ ok: boolean }>>;
  fileContextAction?(payload: Record<string, unknown>): Promise<ApiEnvelope<{ ok?: boolean; message?: string }>>;
  nvmeCacheClear?(): Promise<ApiEnvelope<{ evictedCount?: number; freedBytes?: number; mode?: string }>>;
  clearNvmeCache?(): Promise<ApiEnvelope<unknown>>;
  retentarParteTransferencia?(id: string, partIndex: number): Promise<ApiEnvelope<{ ok?: boolean }>>;
  uploadArquivos?(items: UploadQueueInputItem[]): Promise<ApiEnvelope<UploadQueueResult>>;
  listLocalDrives(): Promise<ApiEnvelope<LocalDriveInfo[]>>;
  pickLocalFolder(): Promise<ApiEnvelope<{ canceled: boolean; path?: string }>>;
  previewLocalRoot(input: { localPath: string; mode: 'backup' | 'mirror'; displayName?: string; ignoreDevArtifacts?: boolean }): Promise<ApiEnvelope<LocalRootPreview>>;
  listLocalRoots(): Promise<ApiEnvelope<LocalRootStatus[]>>;
  addLocalRoot(input: { localPath: string; displayName?: string; mode: 'backup' | 'mirror'; ignoreDevArtifacts?: boolean; customExclusions?: string[] }): Promise<ApiEnvelope<LocalRootStatus>>;
  updateLocalRootMode(input: { id: string; mode: 'backup' | 'mirror' }): Promise<ApiEnvelope<LocalRootStatus>>;
  setLocalRootPaused(input: { id: string; paused: boolean }): Promise<ApiEnvelope<LocalRootStatus>>;
  removeLocalRoot(input: { id: string; deleteRemote: boolean }): Promise<ApiEnvelope<{ removed: boolean; deletedRemote: boolean }>>;
  getPathForFile?(file: File): string;
}

interface LocalDriveInfo {
  letter: string;
  rootPath: string;
  label: string;
  totalBytes: number;
  freeBytes: number;
  driveType: 'fixed' | 'removable' | 'network' | 'unknown';
  isSystemDrive: boolean;
}

interface LocalRootPreview {
  normalizedPath: string;
  isDrive: boolean;
  isSystemDrive: boolean;
  suggestedName: string;
  remotePath: string;
  exclusions: string[];
  warnings: string[];
  overlapWith?: string;
}

interface LocalRootStatus {
  id: string;
  localPath: string;
  displayName: string;
  remotePath: string;
  mode: 'backup' | 'mirror';
  isDrive: boolean;
  isSystemDrive: boolean;
  paused: boolean;
  state: 'idle' | 'scanning' | 'syncing' | 'paused' | 'disconnected' | 'error';
  exclusions: string[];
  lastSyncAt?: number;
  pendingCount: number;
  error?: string;
}

interface TeleVaultExtraBridge {
  fileContextAction?: (payload: Record<string, unknown>) => Promise<{ ok?: boolean; message?: string }>;
  clearNvmeCache?: () => Promise<unknown>;
}

interface Window {
  api: TeleVaultRendererApi;
  televault?: TeleVaultExtraBridge;
}
