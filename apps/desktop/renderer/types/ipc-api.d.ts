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

interface TeleVaultRendererApi {
  rendererStartupReady(): void;
  aoMudarEstado(callback: (state: RendererState) => void): void;
  aoAvisoPerfilAntigo(callback: (warning: { originalPath: string; dataPath: string; activeDataPath: string; message: string }) => void): void;
  openLegacyProfileFolder(): Promise<ApiEnvelope<{ opened: boolean; error?: string }>>;
  estado(): Promise<ApiEnvelope<RendererState>>;
  letras(): Promise<ApiEnvelope<string[]>>;
  qrIniciar(): Promise<ApiEnvelope<unknown>>;
  qrCancelar(): unknown;
  stopReconnect(): unknown;
  abrirUnidade(): void;
  openGithubProfile(): Promise<ApiEnvelope<{ opened: boolean }>>;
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
  forceLocalCloudSync(): Promise<ApiEnvelope<{ status: 'completed' | 'busy' }>>;
  getFileThumbnail(path: string, requestId: string): Promise<ApiEnvelope<{ found: boolean; version?: string; dataUrl?: string; source?: string; reason?: string }>>;
  cancelFileThumbnail?(requestId: string): void;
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
