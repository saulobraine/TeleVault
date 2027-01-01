// TypeScript (Browser), renderer/modules/files-helpers.ts, TeleVault Renderer
namespace TeleVaultUI {
  export interface ContextMenuItem {
    id: string;
    label: string;
    danger?: boolean;
    icon: () => SVGElement;
    run: () => Promise<void> | void;
  }

  export interface QueuedUploadItem {
    name: string;
    isFolder: boolean;
    sizeLabel: string;
    itemCount?: string;
    category: string;
    localPath?: string;
    relativePath?: string;
    files?: Array<{ localPath: string; relativePath: string }>;
  }

  export interface TreeFolderNode {
    name: string;
    path: string;
    count: number;
    state?: string;
    children: TreeFolderNode[];
  }

  const CATEGORY_EXT: Record<string, string[]> = {
    Docs: ['pdf', 'doc', 'docx', 'txt', 'md', 'csv', 'xlsx', 'pptx'],
    Vídeos: ['mp4', 'mkv', 'mov', 'avi', 'webm'],
    Imagens: ['png', 'jpg', 'jpeg', 'webp', 'svg', 'gif', 'raw'],
  };

  export function resolveFileCategory(entry: DriveEntry): string {
    if (entry.category) return entry.category;
    if (entry.type === 'dir') return 'Pastas';
    const extension = (entry.name.split('.').pop() || '').toLowerCase();
    for (const [category, list] of Object.entries(CATEGORY_EXT)) {
      if (list.includes(extension)) return category;
    }
    return 'Binários';
  }

  export function buildFileFolderTree(pastas: FolderInfo[], entries: DriveEntry[]): TreeFolderNode[] {
    // Walk by node reference and sibling name (short compares). Building the
    // full path string per segment made deep listings quadratic: a directory
    // 2000 levels down with 2000 children re-hashed/rebuilt ~12KB path strings
    // millions of times (~16s). Path strings are built once, at node creation.
    const roots: TreeFolderNode[] = [];
    const addPath = (rawPath: string, count: number, state?: string): void => {
      const segments = rawPath.split('/').filter(Boolean);
      let siblings = roots;
      let parentPath = '';
      for (let idx = 0; idx < segments.length; idx++) {
        const segment = segments[idx];
        let node = siblings.find((candidate) => candidate.name === segment);
        if (!node) {
          node = { name: segment, path: `${parentPath}/${segment}`, count: idx === segments.length - 1 ? count : 0, children: [] };
          siblings.push(node);
        }
        if (idx === segments.length - 1 && state !== undefined) node.state = state;
        parentPath = node.path;
        siblings = node.children;
      }
    };
    for (const pasta of pastas) addPath(pasta.path || `/${pasta.title || 'Pasta'}`, Number(pasta.arquivos) || 0);
    for (const entry of entries) if (entry.type === 'dir') addPath(entry.path, Number(entry.itemCount) || 0, entry.state);
    return roots;
  }

  export function resolveFilesRootPath(state: RendererState | null): string {
    const mounted = state?.mounted;
    if (mounted?.mode === 'cfapi' && mounted.mountPath) return mounted.mountPath;
    if (state?.mountMode === 'cfapi' && state.syncRootPath) return state.syncRootPath;
    const letter = mounted?.letter || state?.letter || 'T';
    return `${letter}:\\`;
  }

  export function resolveFilesRootLabel(state: RendererState | null): string {
    const mounted = state?.mounted;
    return mounted?.mode === 'cfapi' || state?.mountMode === 'cfapi' ? 'TeleVault' : resolveFilesRootPath(state);
  }

  export function formatFilesDisplayPath(state: RendererState | null, relPath: string): string {
    const root = resolveFilesRootPath(state);
    const cleaned = relPath.split('/').filter(Boolean).join('\\');
    if (!cleaned) return root;
    return root.endsWith('\\') ? `${root}${cleaned}` : `${root}\\${cleaned}`;
  }

  export function formatFilesLabelPath(state: RendererState | null, relPath: string): string {
    const root = resolveFilesRootLabel(state);
    const cleaned = relPath.split('/').filter(Boolean).join('\\');
    if (!cleaned) return root;
    return root.endsWith('\\') ? `${root}${cleaned}` : `${root}\\${cleaned}`;
  }

  export function buildUploadRemoteTarget(currentDir: string, relativePath: string): string {
    const base = currentDir === '/' ? '' : currentDir.replace(/\/+$/, '');
    const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    return `${base}/${cleanRel}`;
  }

  export function flattenPendingFileUploads(currentDir: string, pending: QueuedUploadItem[]): UploadQueueInputItem[] {
    const items: UploadQueueInputItem[] = [];
    for (const entry of pending) {
      if (entry.isFolder && entry.files?.length) {
        for (const sub of entry.files) {
          if (!sub.localPath) continue;
          items.push({ localPath: sub.localPath, remotePath: buildUploadRemoteTarget(currentDir, sub.relativePath) });
        }
        continue;
      }
      if (!entry.localPath) continue;
      items.push({ localPath: entry.localPath, remotePath: buildUploadRemoteTarget(currentDir, entry.relativePath || entry.name) });
    }
    return items;
  }

  /** Keeps only terminally failed uploads after a partially successful batch. */
  export function retainFailedUploadItems(currentDir: string, pending: QueuedUploadItem[], failedPaths: string[]): QueuedUploadItem[] {
    if (failedPaths.length === 0) return [...pending];
    const failed = new Set(failedPaths);
    const remaining: QueuedUploadItem[] = [];
    for (const entry of pending) {
      if (entry.isFolder && entry.files?.length) {
        const files = entry.files.filter((file) => failed.has(buildUploadRemoteTarget(currentDir, file.relativePath)));
        if (files.length > 0) remaining.push({ ...entry, files, itemCount: `${files.length} ${files.length === 1 ? 'item' : 'itens'}` });
        continue;
      }
      const remotePath = buildUploadRemoteTarget(currentDir, entry.relativePath || entry.name);
      if (failed.has(remotePath)) remaining.push(entry);
    }
    return remaining;
  }
  export type FileSyncOverlayKind = 'error' | 'pending';

  export interface FileSyncOverlay {
    kind: FileSyncOverlayKind;
    label: string;
    pillClass: string;
  }

  export function resolveFileSyncOverlay(state: string | undefined): FileSyncOverlay | null {
    if (state === 'error' || state === 'conflict') return { kind: 'error', label: 'Erro de sync', pillClass: 'badge-err-sm' };
    if (state === 'syncing' || state === 'pending') return { kind: 'pending', label: 'Pendente de sync', pillClass: 'file-state-pill folder' };
    return null;
  }

  export function resolveSyncTreeDotClass(state: string | undefined): string {
    if (state === 'error' || state === 'conflict') return 'dot-err-sm';
    if (state === 'syncing' || state === 'pending') return 'dot-amber-sm';
    if (state === 'paused') return 'dot-paused-sm';
    return '';
  }

  export type SyncedFolderStateKind = 'error' | 'paused' | 'pending' | 'synced';

  export interface SyncedFolderState {
    kind: SyncedFolderStateKind;
    label: string;
    subline: string;
    actionLabel: string | null;
  }

  function syncedFolderDisplayName(folder: FolderInfo): string {
    return folder.title || (folder.path || '').replace(/^\/+/, '');
  }

  function pendingItemsForFolder(folder: FolderInfo, sync: SyncState | null | undefined): number {
    const displayName = syncedFolderDisplayName(folder);
    const itens = sync?.faltantesSync?.itens || [];
    return itens.filter((item) => item.conversa === displayName || item.title === displayName).length;
  }

  /** Pending counts keyed by display name, computed once per pane render.
   *  Without this, each card re-filters every faltante item (O(pastas × itens)). */
  export function buildSyncedFolderPendingCounts(sync: SyncState | null | undefined): Map<string, number> {
    const counts = new Map<string, number>();
    for (const item of sync?.faltantesSync?.itens || []) {
      for (const key of new Set([item.conversa, item.title])) {
        if (typeof key === 'string' && key) counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    return counts;
  }

  export function resolveSyncedFolderState(folder: FolderInfo, sync: SyncState | null | undefined, jobErrorCount = 0, pendingCountOverride?: number): SyncedFolderState {
    if (folder.apagado) return { kind: 'error', label: 'Canal apagado', subline: 'canal apagado', actionLabel: 'Revisar' };
    // Backend-published folder error (syncInfo.errosPorPasta): the catalog
    // message is producer text and is shown verbatim; the code is never
    // turned into UI text. Absent field/entry (old payload) falls through.
    const folderError = folder.chave ? sync?.errosPorPasta?.[folder.chave] : undefined;
    if (folderError) {
      const message = typeof folderError.message === 'string' && folderError.message ? folderError.message : 'Erro na sincronização da pasta.';
      return { kind: 'error', label: 'Erro', subline: message, actionLabel: 'Retentar sync' };
    }
    if (jobErrorCount > 0) return { kind: 'error', label: 'Erro', subline: `${jobErrorCount} item(ns) com erro no último sync`, actionLabel: 'Retentar sync' };
    if (folder.off) return { kind: 'paused', label: 'Pausado', subline: 'fora da unidade', actionLabel: 'Trazer de volta' };
    if (sync?.pausado === true) return { kind: 'paused', label: 'Pausado', subline: 'sincronização pausada', actionLabel: 'Retomar sincronização' };
    const pendingCount = pendingCountOverride ?? pendingItemsForFolder(folder, sync);
    if (pendingCount > 0) return { kind: 'pending', label: 'Pendente', subline: `${pendingCount} itens na fila · faltantes`, actionLabel: 'Sincronizar' };
    if (sync?.rodando === true && sync?.progresso?.conversa === syncedFolderDisplayName(folder)) {
      return { kind: 'pending', label: 'Pendente', subline: 'sincronizando pasta…', actionLabel: 'Sincronizar' };
    }
    return { kind: 'synced', label: 'Sincronizado', subline: '', actionLabel: 'Pausar pasta' };
  }

  export interface DriveSyncSelectiveNode {
    name: string;
    path: string;
    itemPaths: string[];
    bytes: number;
    children: DriveSyncSelectiveNode[];
  }

  export function isDriveSyncEligibleStatus(status: string): boolean {
    return status === 'upload-eligible' || status === 'download-placeholder-eligible';
  }

  // Path is built lazily via buildPath() only when the node is created;
  // finding by name avoids comparing/building deep path strings per segment.
  function selectiveNodeFor(children: DriveSyncSelectiveNode[], name: string, buildPath: () => string): DriveSyncSelectiveNode {
    let node = children.find((child) => child.name === name);
    if (!node) {
      node = { name, path: buildPath(), itemPaths: [], bytes: 0, children: [] };
      children.push(node);
    }
    return node;
  }

  export function buildDriveSyncSelectiveTree(items: DriveSyncPlanItem[]): DriveSyncSelectiveNode[] {
    const roots: DriveSyncSelectiveNode[] = [];
    for (const item of items) {
      if (!isDriveSyncEligibleStatus(item.status)) continue;
      const segments = String(item.path || '').replace(/^\//, '').split('/').filter(Boolean);
      if (segments.length === 0) continue;
      let parent: DriveSyncSelectiveNode | null = null;
      let siblings = roots;
      for (const segment of segments.slice(0, -1)) {
        const parentPath = parent ? parent.path : '';
        parent = selectiveNodeFor(siblings, segment, () => (parentPath ? `${parentPath}/${segment}` : segment));
        siblings = parent.children;
      }
      const target = parent || selectiveNodeFor(roots, '(raiz)', () => '');
      target.itemPaths.push(item.path);
      target.bytes += typeof item.size === 'number' ? item.size : 0;
    }
    return roots;
  }

  export function selectiveFolderPaths(node: DriveSyncSelectiveNode): string[] {
    return [...node.itemPaths, ...node.children.flatMap((child) => selectiveFolderPaths(child))];
  }

  export function collectDriveSyncSelectivePaths(items: DriveSyncPlanItem[], excluded: Set<string>): { paths: string[]; bytes: number; count: number } {
    const paths: string[] = [];
    let bytes = 0;
    for (const item of items) {
      if (!isDriveSyncEligibleStatus(item.status) || excluded.has(item.path)) continue;
      paths.push(item.path);
      bytes += typeof item.size === 'number' ? item.size : 0;
    }
    return { paths, bytes, count: paths.length };
  }
  export function deriveWizardFolderName(localPath: string): string {
    const clean = String(localPath || '').trim().replace(/[\\/]+$/, '');
    if (!clean) return '';
    const segments = clean.split(/[\\/]+/).filter(Boolean);
    const last = segments.length > 0 ? segments[segments.length - 1] : '';
    return /^[a-zA-Z]:$/.test(last) ? '' : last;
  }

  export function isWizardLocalPathValid(localPath: string): boolean {
    const value = String(localPath || '').trim();
    if (!value) return false;
    return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/') || /[\\/]/.test(value);
  }

  export type DriveEntrySortKey = 'name' | 'size' | 'state';
  export type DriveSortDirection = 'asc' | 'desc';

  const DRIVE_STATE_RANK: Record<string, number> = {
    error: 0,
    conflict: 1,
    syncing: 2,
    pending: 3,
    pinned: 4,
    hydrated: 5,
    'online-only': 6,
    ignored: 7,
  };

  export function sortDriveEntries(entries: DriveEntry[], key: DriveEntrySortKey, direction: DriveSortDirection): DriveEntry[] {
    const sign = direction === 'desc' ? -1 : 1;
    return [...entries].sort((left, right) => {
      const leftGroup = left.type === 'dir' ? 0 : 1;
      const rightGroup = right.type === 'dir' ? 0 : 1;
      if (leftGroup !== rightGroup) return leftGroup - rightGroup;
      let comparison = 0;
      if (key === 'size') comparison = (left.size || 0) - (right.size || 0);
      else if (key === 'state') comparison = (DRIVE_STATE_RANK[left.state || ''] ?? 8) - (DRIVE_STATE_RANK[right.state || ''] ?? 8);
      else comparison = left.name.localeCompare(right.name, 'pt-BR');
      if (comparison !== 0) return comparison * sign;
      return left.name.localeCompare(right.name, 'pt-BR');
    });
  }
}
