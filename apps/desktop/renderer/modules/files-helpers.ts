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
    const roots = new Map<string, TreeFolderNode>();
    const addPath = (rawPath: string, count: number): void => {
      const segments = rawPath.split('/').filter(Boolean);
      let currentMap = roots;
      let built = '';
      for (let idx = 0; idx < segments.length; idx++) {
        built += `/${segments[idx]}`;
        let node = currentMap.get(built);
        if (!node) {
          node = { name: segments[idx], path: built, count: idx === segments.length - 1 ? count : 0, children: [] };
          currentMap.set(built, node);
        }
        const nextMap = new Map<string, TreeFolderNode>();
        for (const child of node.children) nextMap.set(child.path, child);
        currentMap = nextMap;
        if (idx + 1 < segments.length && !node.children.some((c) => c.path === `${built}/${segments[idx + 1]}`)) {
          const childNode: TreeFolderNode = { name: segments[idx + 1], path: `${built}/${segments[idx + 1]}`, count: idx + 1 === segments.length - 1 ? count : 0, children: [] };
          node.children.push(childNode);
          currentMap.set(childNode.path, childNode);
        }
      }
    };
    for (const pasta of pastas) addPath(pasta.path || `/${pasta.title || 'Pasta'}`, Number(pasta.arquivos) || 0);
    for (const entry of entries) if (entry.type === 'dir') addPath(entry.path, Number(entry.itemCount) || 0);
    return Array.from(roots.values());
  }

  export function resolveFilesRootLabel(state: RendererState | null): string {
    const mounted = state?.mounted;
    if (mounted?.mode === 'cfapi' && mounted.mountPath) return mounted.mountPath;
    if (state?.mountMode === 'cfapi' && state.syncRootPath) return state.syncRootPath;
    const letter = mounted?.letter || state?.letter || 'T';
    return `${letter}:\\`;
  }

  export function formatFilesDisplayPath(state: RendererState | null, relPath: string): string {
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
}
