import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PinState, SyncJournalStore } from '../cfapi/sync-journal';
import type { PlaceholderOps } from '../cfapi/reconciler';
import type { DiskEntry, UsnChange, UsnSource } from '../cfapi/discovery';
import { runBootDiscovery } from '../cfapi/discovery';
import type { FolderStatusAggregator, FolderStatusOptions } from '../cfapi/folder-status';
import { CacheQuotaEvictor } from '../cfapi/cache-evictor';
import type { EvictableEntry } from '../cfapi/cache-evictor';
import { NavigationPaneHelper, deriveNamespaceClsid } from '../cfapi/navigation-pane';
import { ShellExtRegistrar } from '../cfapi/shell-ext-registrar';
import type { SidecarLifecycleEvent } from '../cfapi/lifecycle';
import { buildRemoteEntriesFromIndex, normalizeRelPath, scanDiskEntries } from './cfapi-materialize';
import * as brand from '../brand';

export type SidecarSender = (cmd: Record<string, unknown>) => Promise<unknown>;

/** True when the sidecar rejected with ERROR_NOT_A_CLOUD_FILE (0x80070178). */
export function isNotACloudFileError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('80070178') || /arquivo n[ãa]o [ée]/i.test(msg) || /not a cloud file/i.test(msg);
}

function normalizeSyncRootPrefix(syncRootPath: string): string {
  return syncRootPath.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

function toSafeRelativePlaceholderPath(
  folderPath: string,
  syncRootPath: string | undefined,
  allowRoot: boolean,
): string {
  const normalized = folderPath.replace(/\\/g, '/');
  const looksAbsolute = normalized.includes(':') || normalized.startsWith('//') || normalized.startsWith('/');
  if (syncRootPath && looksAbsolute) {
    const root = normalizeSyncRootPrefix(syncRootPath);
    const lower = normalized.replace(/\/+$/, '').toLowerCase();
    if (lower === root) {
      if (allowRoot) return '';
      throw new Error(`placeholder path must be non-empty: ${folderPath}`);
    }
    if (!lower.startsWith(`${root}/`)) {
      throw new Error(`placeholder path must be inside SyncRoot: ${folderPath}`);
    }
    const rel = normalized.slice(root.length + 1).replace(/^\/+|\/+$/g, '');
    if (!rel && !allowRoot) throw new Error(`placeholder path must be non-empty: ${folderPath}`);
    if (rel.includes(':')) throw new Error(`placeholder path must be a safe relative path: ${folderPath}`);
    return rel;
  }
  if (folderPath.includes(':') || normalized.startsWith('//')) {
    throw new Error(`placeholder path must be a safe relative path: ${folderPath}`);
  }
  const rel = normalized.replace(/^\/+|\/+$/g, '');
  if (!rel && !allowRoot) throw new Error(`placeholder path must be non-empty: ${folderPath}`);
  return rel;
}

export function createFolderStatusCallbacks(
  send: SidecarSender,
  log?: (...args: unknown[]) => void,
  syncRootPath?: string,
): Pick<FolderStatusOptions, 'setInSyncState' | 'notifyShellItem'> {
  // FolderStatusAggregator fires these without awaiting, so an unhandled
  // rejection here reached the crash guard as UNHANDLED REJECTION
  // (CfSetInSyncState ... 0x80070178). The not-a-cloud-file outcome is expected
  // and warned at most once per path per minute; everything else propagates.
  const warnedAt = new Map<string, number>();
  const warnOnce = (key: string): void => {
    const now = Date.now();
    if (now - (warnedAt.get(key) ?? 0) < 60_000) return;
    if (warnedAt.size >= 1024) warnedAt.delete(warnedAt.keys().next().value as string);
    warnedAt.set(key, now);
    log?.('CfApi: setInSyncState ignorado (não é placeholder):', key);
  };
  return {
    setInSyncState: async (folderPath, inSync) => {
      const relPath = toSafeRelativePlaceholderPath(folderPath, syncRootPath, false);
      try {
        await send({ action: 'setInSyncState', path: relPath, state: inSync ? 1 : 2 });
      } catch (err) {
        if (!isNotACloudFileError(err)) throw err;
        warnOnce(relPath);
      }
    },
    notifyShellItem: async (folderPath) => {
      const relPath = toSafeRelativePlaceholderPath(folderPath, syncRootPath, true);
      await send({ action: 'notifyShellItem', path: relPath, isDir: true });
    },
  };
}

interface DiskAllocationStat {
  path: string;
  allocatedBytes: number;
  lastAccessMs: number;
  /** Raw wire label from the sidecar; normalized by normalizePinState. */
  pinState?: string;
  inSync?: boolean;
}

export interface ExplorerIntegrationDeps {
  syncRootPath: string;
  iconPath: string;
  send: SidecarSender;
  navPane?: NavigationPaneHelper;
  log?: (...args: unknown[]) => void;
}

export async function registerExplorerIntegration(deps: ExplorerIntegrationDeps): Promise<void> {
  try {
    await deps.send({
      action: 'ensureRootDesktopIni',
      path: deps.syncRootPath,
      iconPath: deps.iconPath,
      infoTip: `${brand.rootDisplayName} — Cofre Criptografado no Telegram`,
    });
  } catch (err) {
    deps.log?.('ensureRootDesktopIni falhou:', err instanceof Error ? err.message : String(err));
  }
  try {
    // WinRT StorageProviderSyncRootManager already owns the Explorer Navigation Pane entry;
    // unregister any legacy custom CLSID to prevent duplicate sidebar entries.
    const helper = deps.navPane ?? new NavigationPaneHelper();
    const clsid = deriveNamespaceClsid(deps.syncRootPath);
    await helper.unregister(clsid);
  } catch (err) {
    deps.log?.('NavigationPaneHelper.unregister falhou:', err instanceof Error ? err.message : String(err));
  }
}

export async function registerShellExtensionIfPresent(opts: {
  dllPath: string;
  enableOverlays?: boolean;
  registrar?: ShellExtRegistrar;
  existsSync?: (p: string) => boolean;
  log?: (...args: unknown[]) => void;
}): Promise<boolean> {
  const exists = opts.existsSync ?? fs.existsSync;
  if (!exists(opts.dllPath)) return false;
  try {
    const registrar = opts.registrar ?? new ShellExtRegistrar();
    await registrar.register({ dllPath: opts.dllPath, enableOverlays: opts.enableOverlays });
    return true;
  } catch (err) {
    opts.log?.('ShellExtRegistrar.register falhou:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * The sidecar labels CF_PIN_STATE_UNSPECIFIED as 'inherit'
 * (pin_state_label in placeholders.rs) — the journal vocabulary has no
 * 'inherit', so unmapped stats made every file look pinned-for-eviction
 * purposes and the evictor never had a candidate. Unknown labels fail
 * closed as 'pinned': never dehydrate on a guess.
 */
function normalizePinState(label: string | undefined, fallback: PinState | undefined): PinState {
  if (label === undefined) return fallback ?? 'unspecified';
  if (label === 'inherit' || label === 'unspecified') return 'unspecified';
  if (label === 'pinned' || label === 'unpinned' || label === 'excluded') return label;
  return 'pinned';
}

const DISK_STATS_ERROR_LOG_COOLDOWN_MS = 60_000;
const diskStatsErrorState = new Map<string, { lastLoggedAt: number; suppressed: number; lastMessage: string }>();

function logDiskStatsErrorRateLimited(
  syncRootPath: string,
  message: string,
  log?: (...args: unknown[]) => void,
): void {
  if (!log) return;
  const now = Date.now();
  const key = syncRootPath.toLowerCase();
  const state = diskStatsErrorState.get(key);
  if (state && state.lastMessage === message && now - state.lastLoggedAt < DISK_STATS_ERROR_LOG_COOLDOWN_MS) {
    state.suppressed++;
    return;
  }
  const suppressedSuffix = state && state.suppressed > 0 ? ` (${state.suppressed} ocorrência(s) suprimida(s))` : '';
  diskStatsErrorState.set(key, { lastLoggedAt: now, suppressed: 0, lastMessage: message });
  log(`[cache] getDiskAllocationStats falhou; cota desabilitada e nada será evictado: ${message}${suppressedSuffix}`);
}

/** Resets rate-limit state for deterministic unit tests. */
export function resetDiskStatsErrorLogState(): void {
  diskStatsErrorState.clear();
}

export async function collectEvictableEntries(
  syncRootPath: string,
  journal: SyncJournalStore,
  send: SidecarSender,
  log?: (...args: unknown[]) => void,
): Promise<EvictableEntry[]> {
  let failedWithError = false;
  // Query the SyncRoot itself with relative path '' (sidecar dispatch_disk_allocation_stats
  // resolves '' against the registered root without passing the absolute reparse-point root).
  const res = await send({ action: 'getDiskAllocationStats', path: '' }).catch((err: unknown) => {
    failedWithError = true;
    const message = (err as Error)?.message ?? String(err);
    logDiskStatsErrorRateLimited(syncRootPath, message, log);
    return null;
  }) as {
    totalAllocatedBytes?: number;
    hydratedFiles?: DiskAllocationStat[];
    skippedCount?: number;
  } | null;
  const stats = Array.isArray(res?.hydratedFiles) ? res.hydratedFiles : [];
  const rawSkippedCount = res?.skippedCount;
  const hasValidSkippedCount = typeof rawSkippedCount === 'number'
    && Number.isSafeInteger(rawSkippedCount)
    && rawSkippedCount >= 0;
  const skippedCount = hasValidSkippedCount ? rawSkippedCount : 0;
  if (!res) {
    if (!failedWithError) {
      logDiskStatsErrorRateLimited(syncRootPath, 'sem resposta de getDiskAllocationStats; cota desabilitada.', log);
    }
  } else if (!hasValidSkippedCount) log?.(`[cache] completude do inventário desconhecida: skippedCount ausente ou inválido; ${stats.length} arquivo(s) hidratado(s) reportado(s).`);
  else if (skippedCount > 0) log?.(`[cache] inventário parcial: ${skippedCount} reparse point(s) ignorado(s); ${stats.length} arquivo(s) hidratado(s) reportado(s).`);
  else log?.(`[cache] ${stats.length} arquivo(s) hidratado(s) reportado(s) pelo sidecar.`);
  return stats.map((stat) => {
    const entry = journal.get(stat.path);
    return {
      path: stat.path,
      size: stat.allocatedBytes,
      hydrated: true,
      inSync: stat.inSync ?? entry?.inSync ?? true,
      pinState: normalizePinState(stat.pinState, entry?.pinState),
      lastAccessMs: stat.lastAccessMs,
    };
  });
}

export function createSidecarPlaceholderOps(syncRootPath: string, send: SidecarSender): PlaceholderOps {
  return {
    createPlaceholder: async (relPath, entry) => {
      await send({ action: 'createPlaceholder', path: relPath, size: entry.size, isDir: entry.type === 'dir', mtimeMs: entry.mtimeMs });
    },
    updatePlaceholder: async (relPath, opts) => {
      await send({ action: 'updatePlaceholder', path: relPath, size: opts.entry.size, mtimeMs: opts.entry.mtimeMs, dehydrate: opts.dehydrate });
    },
    deletePlaceholder: async (relPath) => {
      await send({ action: 'deletePlaceholder', path: relPath });
    },
    renamePlaceholder: async (fromPath, toPath) => {
      await send({ action: 'renamePlaceholder', from: fromPath, to: toPath });
    },
    copyToConflict: async (relPath, conflictPath) => {
      const src = path.join(syncRootPath, relPath);
      const dst = path.join(syncRootPath, conflictPath);
      try {
        await fs.promises.copyFile(src, dst);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
    },
  };
}

interface RawUsnChange {
  usn: number;
  path: string;
  oldPath?: string;
  reason?: UsnChange['reason'];
  reasonFlags?: number;
  pinState?: PinState;
}

export function mapUsnReasonFlags(flags: number): UsnChange['reason'] {
  if ((flags & 0x00000200) !== 0) return 'delete';
  if ((flags & 0x00002000) !== 0) return 'rename';
  if ((flags & 0x00000100) !== 0) return 'create';
  if ((flags & 0x00100000) !== 0) return 'pin';
  return 'edit';
}

export function createSidecarUsnSource(syncRootPath: string, send: SidecarSender): UsnSource {
  return {
    queryUsnJournal: async () => {
      const res = await send({ action: 'queryUsnJournal', syncRootPath }) as { journalId?: string; nextUsn?: number } | null;
      if (!res || typeof res.journalId !== 'string' || typeof res.nextUsn !== 'number') return null;
      return { journalId: res.journalId, nextUsn: res.nextUsn };
    },
    readUsnChanges: async (journalId, sinceUsn) => {
      const res = await send({ action: 'readUsnChanges', syncRootPath, journalId, startUsn: sinceUsn }) as {
        wrapped?: boolean;
        nextUsn?: number;
        changes?: RawUsnChange[];
      } | null;
      const rawChanges = Array.isArray(res?.changes) ? res.changes : [];
      const changes: UsnChange[] = rawChanges.map((item) => ({
        usn: item.usn,
        path: item.path,
        oldPath: item.oldPath,
        reason: item.reason ?? mapUsnReasonFlags(item.reasonFlags ?? 0),
        pinState: item.pinState,
      }));
      return {
        wrapped: Boolean(res?.wrapped),
        nextUsn: typeof res?.nextUsn === 'number' ? res.nextUsn : sinceUsn,
        changes,
      };
    },
  };
}

export interface PackagedResourceDeps {
  resourcesPath?: string;
  existsSync?: (targetPath: string) => boolean;
}

function resolvePackagedResource(relativeSegments: string[], deps: PackagedResourceDeps = {}): string {
  const rel = path.join(...relativeSegments);
  const resourcesPath = deps.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const candidates = [
    resourcesPath ? path.join(resourcesPath, rel) : null,
    path.join(__dirname, '..', '..', rel),
    path.join(path.dirname(process.execPath), 'resources', rel),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates.find((candidate): candidate is string => Boolean(candidate)) ?? path.join(__dirname, '..', '..', rel);
}

export function resolveIconPath(deps: PackagedResourceDeps = {}): string {
  return resolvePackagedResource(['assets', 'icon.ico'], deps);
}

export function resolveShellExtDllPath(deps: PackagedResourceDeps = {}): string {
  return resolvePackagedResource(['vendor', 'televault-shellext', 'bin', 'televault_shellext.dll'], deps);
}

export function resolveSyncJournalPath(dataDir: string | undefined, syncRootPath: string): string {
  const trimmed = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (trimmed) return path.join(trimmed, 'cfapi-sync-journal.db');
  return path.join(syncRootPath, '.sync_journal.db');
}

export interface DefaultSyncRootDeps {
  homedir?: () => string;
  appData?: string;
  existsSync?: (targetPath: string) => boolean;
  readdirSync?: (targetPath: string) => string[];
}

function hasDirectoryContent(
  directoryPath: string,
  existsSync: (targetPath: string) => boolean,
  readdirSync: (targetPath: string) => string[],
): boolean {
  if (!existsSync(directoryPath)) return false;
  try {
    return readdirSync(directoryPath).length > 0;
  } catch {
    return false;
  }
}

/**
 * Single source of truth for the SyncRoot folder. New installs use
 * `%USERPROFILE%\TeleVault`, while existing `%APPDATA%\TeleVault\SyncRoot`
 * folders that already contain data are preserved to avoid orphaning user data.
 */
export function defaultSyncRootPath(deps: DefaultSyncRootDeps = {}): string {
  const resolveHome = deps.homedir ?? os.homedir;
  const homeDir = resolveHome();
  const appData = deps.appData
    ?? (process.env.APPDATA || path.join(process.env.USERPROFILE || homeDir, 'AppData', 'Roaming'));
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readdirSync = deps.readdirSync ?? ((targetPath: string) => fs.readdirSync(targetPath));

  const legacyPath = path.join(appData, brand.rootDisplayName, 'SyncRoot');
  if (hasDirectoryContent(legacyPath, existsSync, readdirSync)) return legacyPath;

  return path.join(homeDir, brand.rootDisplayName);
}

export async function getSidecarCacheStats(
  syncRootPath: string,
  cacheSizeGB: unknown,
  send: SidecarSender | null,
): Promise<{
  mode: 'cfapi';
  totalAllocatedBytes: number;
  maxCacheBytes: number;
  hydratedCount: number;
  hydratedFiles: Array<{ path: string; allocatedBytes: number; lastAccessMs: number; pinState: string; inSync: boolean }>;
  skippedCount: number;
  statsComplete: boolean;
}> {
  const maxCacheBytes = Math.max(1, Number(cacheSizeGB) || 10) * 1024 * 1024 * 1024;
  if (!send) {
    return { mode: 'cfapi', totalAllocatedBytes: 0, maxCacheBytes, hydratedCount: 0, hydratedFiles: [], skippedCount: 0, statsComplete: false };
  }
  const res = await send({ action: 'getDiskAllocationStats', path: '' }).catch(() => null) as {
    totalAllocatedBytes?: number;
    hydratedFiles?: Array<{ path: string; allocatedBytes: number; lastAccessMs: number; pinState: string; inSync: boolean }>;
    skippedCount?: number;
  } | null;
  const hydratedFiles = Array.isArray(res?.hydratedFiles) ? res.hydratedFiles : [];
  const rawSkippedCount = res?.skippedCount;
  const hasValidSkippedCount = typeof rawSkippedCount === 'number'
    && Number.isSafeInteger(rawSkippedCount)
    && rawSkippedCount >= 0;
  const skippedCount = hasValidSkippedCount ? rawSkippedCount : 0;
  const rawAllocatedBytes = res?.totalAllocatedBytes;
  const hasValidAllocatedBytes = typeof rawAllocatedBytes === 'number'
    && Number.isFinite(rawAllocatedBytes)
    && rawAllocatedBytes >= 0;
  return {
    mode: 'cfapi',
    totalAllocatedBytes: hasValidAllocatedBytes ? rawAllocatedBytes : 0,
    maxCacheBytes,
    hydratedCount: hydratedFiles.length,
    hydratedFiles,
    skippedCount,
    statsComplete: Boolean(
      res
      && Array.isArray(res.hydratedFiles)
      && hasValidAllocatedBytes
      && hasValidSkippedCount
      && skippedCount === 0,
    ),
  };
}

export async function clearSidecarCache(
  syncRootPath: string,
  journal: SyncJournalStore,
  send: SidecarSender,
  folderStatus: FolderStatusAggregator | null,
): Promise<{ evictedCount: number; freedBytes: number }> {
  const entries = await collectEvictableEntries(syncRootPath, journal, send);
  const sizeByPath = new Map(entries.map((entry) => [entry.path, entry.size]));
  const evictor = new CacheQuotaEvictor({
    cacheSizeGB: 1e-9,
    dehydratePlaceholder: async (relPath: string) => {
      await send({ action: 'dehydratePlaceholder', path: relPath });
      folderStatus?.setFileState(relPath, 'online-only');
    },
  });
  const evicted = await evictor.evictIfNeeded(entries);
  const freedBytes = evicted.reduce((sum, rel) => sum + (sizeByPath.get(rel) || 0), 0);
  return { evictedCount: evicted.length, freedBytes };
}

export interface BootDiscoveryRuntimeDeps {
  syncRootPath: string;
  indexStore: Parameters<typeof buildRemoteEntriesFromIndex>[0];
  journal: SyncJournalStore;
  send: SidecarSender;
  cacheEvictor: CacheQuotaEvictor;
  folderStatus: FolderStatusAggregator | null;
  forwardEvent: (event: SidecarLifecycleEvent) => Promise<void>;
  onDiskSnapshot?: (entries: DiskEntry[]) => void;
  signal?: AbortSignal;
  log: (...args: unknown[]) => void;
}

export async function runBackgroundBootDiscovery(deps: BootDiscoveryRuntimeDeps): Promise<void> {
  try {
    const usnSource = createSidecarUsnSource(deps.syncRootPath, deps.send);
    const diskEntries = await scanDiskEntries(deps.syncRootPath, deps.send);
    const diskScanComplete = diskEntries.scanMeta?.complete !== false;
    if (!diskScanComplete) {
      deps.log(
        `[cfapi] Scan de disco parcial no boot (skippedDirs=${diskEntries.scanMeta?.skippedDirs ?? 0}, skippedFiles=${diskEntries.scanMeta?.skippedFiles ?? 0}); deleções locais serão bloqueadas.`,
      );
    }
    deps.onDiskSnapshot?.(diskEntries);
    const remoteEntries = buildRemoteEntriesFromIndex(deps.indexStore);
    await runBootDiscovery({
      journal: deps.journal,
      remoteEntries,
      diskEntries,
      diskScanComplete,
      log: deps.log,
      usnSource,
      onLocalCreate: async (rawRel) => {
        const relPath = normalizeRelPath(rawRel);
        if (!relPath) return;
        const info = await deps.send({ action: 'getPlaceholderInfo', path: relPath }).catch(() => null) as { exists?: unknown; isPlaceholder?: unknown } | null;
        if (info?.exists !== true || info.isPlaceholder !== false) {
          deps.log('CfApi boot discovery: arquivo local não existe mais ou probe placeholder inconclusivo/positivo; adiando evento.');
          return;
        }
        deps.folderStatus?.setFileState(relPath, 'pending');
        await deps.forwardEvent({ event: 'fileClosed', path: relPath, isPlaceholder: false });
      },
      onLocalEdit: async (rawRel) => {
        const relPath = normalizeRelPath(rawRel);
        if (!relPath) return;
        const info = await deps.send({ action: 'getPlaceholderInfo', path: relPath }).catch(() => null) as { exists?: unknown; isPlaceholder?: unknown } | null;
        if (info?.exists !== true || info.isPlaceholder !== false) {
          deps.log('CfApi boot discovery: edição ausente ou probe placeholder inconclusivo/positivo; adiando evento.');
          return;
        }
        deps.folderStatus?.setFileState(relPath, 'pending');
        await deps.forwardEvent({ event: 'fileClosed', path: relPath, isPlaceholder: false });
      },
      onLocalRename: async (rawFrom, rawTo) => {
        const fromPath = normalizeRelPath(rawFrom);
        const toPath = normalizeRelPath(rawTo);
        if (!fromPath || !toPath) return;
        deps.folderStatus?.removeFile(fromPath);
        deps.folderStatus?.setFileState(toPath, 'pending');
        await deps.forwardEvent({ event: 'renameCompleted', fromPath, path: toPath });
      },
      onLocalDelete: async (rawRel) => {
        const relPath = normalizeRelPath(rawRel);
        if (!relPath) return;
        const absPath = path.join(deps.syncRootPath, relPath);
        try {
          await fs.promises.lstat(absPath);
          deps.log(`[cfapi] Ignorando delete local falso: ${relPath} (arquivo ainda existe no disco)`);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT') {
            deps.log(`[cfapi] Ignorando delete local falso: ${relPath} (erro ao validar disco: ${String(code || err)})`);
            return;
          }
        }
        const info = await deps.send({ action: 'getPlaceholderInfo', path: relPath }).catch(() => null) as { exists?: unknown } | null;
        if (info?.exists !== false) {
          deps.log(`[cfapi] Ignorando delete local falso: ${relPath} (probe placeholder inconclusivo ou existente: exists=${String(info?.exists)})`);
          return;
        }
        deps.folderStatus?.removeFile(relPath);
        await deps.forwardEvent({ event: 'deleteCompleted', path: relPath });
      },
      onPinChange: async (relPath, pinState) => {
        const action = pinState === 'pinned' ? 'hydratePlaceholder' : 'dehydratePlaceholder';
        await deps.send({ action, path: relPath });
        deps.folderStatus?.setFileState(relPath, pinState === 'pinned' ? 'pinned' : 'online-only');
      },
    });
    const evictable = await collectEvictableEntries(deps.syncRootPath, deps.journal, deps.send, deps.log);
    const evicted = await deps.cacheEvictor.evictIfNeeded(evictable);
    for (const relPath of evicted) deps.folderStatus?.setFileState(relPath, 'online-only');
    deps.log(`[cache] boot discovery: ${evictable.length} hidratado(s) avaliado(s), ${evicted.length} desidratado(s).`);
  } catch (err) {
    deps.log('CfApi boot discovery falhou:', err instanceof Error ? err.message : String(err));
  }
}
