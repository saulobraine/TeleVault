// TypeScript (Browser), renderer/modules/transfers-tracker.ts, TeleVault Renderer
namespace TeleVaultUI {
  // Keep the renderer's fallback aligned with the main-process session retention.
  export const MAX_HISTORY_ITEMS = 200;
  const MAX_ERROR_HISTORY_ITEMS = 50;

  export interface ActiveModeMeta {
    rowClass: string;
    icoClass: string;
    badgeClass: string;
    badgeText: string;
    speedClass: string;
    pctClass: string;
    barClass: string;
  }

  export interface ResolvedPartItem {
    partIndex: number;
    displayNumber: number;
    totalParts: number;
    plainSize: number;
    doneBytes: number;
    status: 'pending' | 'uploading' | 'downloading' | 'done' | 'error';
    msgId?: number;
    error?: string;
  }

  export const ACTIVE_MODE_META: Record<string, ActiveModeMeta> = {
    download: { rowClass: '', icoClass: ' down', badgeClass: ' down', badgeText: 'DOWNLOAD', speedClass: 'text-green', pctClass: ' down', barClass: ' down' },
    encrypting: { rowClass: ' tr-encrypting', icoClass: ' encrypting', badgeClass: ' encrypting', badgeText: 'CRIPTOGRAFANDO', speedClass: 'text-encrypting', pctClass: ' encrypting', barClass: ' encrypting' },
    paused: { rowClass: ' tr-paused', icoClass: ' paused', badgeClass: ' paused', badgeText: 'PAUSADO', speedClass: 'text-muted', pctClass: ' paused', barClass: ' paused' },
    error: { rowClass: ' tr-error', icoClass: ' error', badgeClass: ' error', badgeText: 'ERRO', speedClass: 'text-err', pctClass: ' error', barClass: ' error' },
    upload: { rowClass: '', icoClass: '', badgeClass: '', badgeText: 'UPLOAD', speedClass: 'text-cyan', pctClass: '', barClass: '' },
  };

  type LocalHistoryEntry = TransferSnapshot & { ts: number; partsState?: TransferPartState[] };

  function resolveSyntheticPartStatus(
    item: TransferActivityItem,
    doneBytes: number,
    plainSize: number,
    isDownload: boolean,
    idx: number,
    doneTotal: number,
    offset: number,
  ): 'pending' | 'uploading' | 'downloading' | 'done' | 'error' {
    if (item.doneFlag || doneBytes >= plainSize) return 'done';
    if (item.status === 'error' || item.error) return 'error';
    if (doneBytes > 0 || (idx === 0 && doneTotal >= 0 && offset === 0)) {
      return isDownload ? 'downloading' : 'uploading';
    }
    return 'pending';
  }

  export function resolveTransferParts(item: TransferActivityItem, partSizeMib: number): ResolvedPartItem[] {
    if (Array.isArray(item.partsState) && item.partsState.length > 0) {
      const zeroBased = item.partsState.some((part) => part.partIndex === 0);
      const totalParts = item.partsState[0].totalParts || item.partsState.length;
      return item.partsState.map((part) => ({
        partIndex: part.partIndex,
        displayNumber: zeroBased ? part.partIndex + 1 : part.partIndex,
        totalParts,
        plainSize: Number(part.plainSize) || 0,
        doneBytes: Number(part.doneBytes) || 0,
        status: part.status || 'pending',
        msgId: part.msgId,
        error: part.error,
      }));
    }
    const partSizeBytes = Math.max(1, partSizeMib) * 1024 * 1024;
    const totalBytes = Number(item.total) || 0;
    if (totalBytes <= partSizeBytes) return [];
    const totalParts = Math.ceil(totalBytes / partSizeBytes);
    const doneTotal = Number(item.done) || 0;
    const isDownload = /baix|down/i.test(item.type || '');
    const parts: ResolvedPartItem[] = [];
    for (let idx = 0; idx < totalParts; idx++) {
      const offset = idx * partSizeBytes;
      const plainSize = Math.min(partSizeBytes, Math.max(0, totalBytes - offset));
      const doneBytes = Math.max(0, Math.min(plainSize, doneTotal - offset));
      const status = resolveSyntheticPartStatus(item, doneBytes, plainSize, isDownload, idx, doneTotal, offset);
      parts.push({ partIndex: idx, displayNumber: idx + 1, totalParts, plainSize, doneBytes, status });
    }
    return parts;
  }

  export function partStatusLabel(status: ResolvedPartItem['status']): { text: string; cls: string } {
    if (status === 'done') return { text: 'Concluída', cls: 'part-badge done' };
    if (status === 'uploading') return { text: 'Enviando', cls: 'part-badge active' };
    if (status === 'downloading') return { text: 'Baixando', cls: 'part-badge active' };
    if (status === 'error') return { text: 'Erro', cls: 'part-badge error' };
    return { text: 'Pendente', cls: 'part-badge pending' };
  }

  function hasSnapshotError(item: TransferActivityItem | TransferSnapshot): boolean {
    if ('status' in item && item.status === 'error') return true;
    if (item.error) return true;
    return Array.isArray(item.partsState) && item.partsState.some((part) => part.status === 'error' || Boolean(part.error));
  }

  export class TransferHistoryTracker {
    private _previousActive: Map<string, TransferSnapshot>;
    private _localHistory: LocalHistoryEntry[];
    private _localErrors: LocalHistoryEntry[];
    private _cancelledKeys: Set<string>;

    constructor() {
      this._previousActive = new Map();
      this._localHistory = [];
      this._localErrors = [];
      this._cancelledKeys = new Set();
    }

    clearLocal(): void {
      this._localHistory = [];
      this._localErrors = [];
      this._cancelledKeys.clear();
    }

    markCancelled(id: string | number | undefined): void {
      if (id == null) return;
      this._cancelledKeys.add(String(id));
    }

    track(activity: TransferActivityItem[], serverHistory?: TransferActivityItem[]): boolean {
      const visible = (activity || []).filter((a) => /envi|up|baix|down/i.test(a.type || ''));
      const currentMap = this._buildMap(visible);
      const changed = this._hasMembershipChanged(currentMap);
      this._recordFinished(currentMap, serverHistory);
      if (Array.isArray(serverHistory)) {
        for (const item of serverHistory) {
          if (!hasSnapshotError(item)) continue;
          const key = item.id != null ? String(item.id) : this._historyKey(item);
          if (this._cancelledKeys.has(key)) {
            this._cancelledKeys.delete(key);
            continue;
          }
          this._appendError(key, this._snapshotItem(item));
        }
      }
      this._previousActive = currentMap;
      return changed;
    }

    mergedHistory(serverHistory?: TransferActivityItem[]): TransferHistoryEntry[] {
      const merged = new Map<string, TransferHistoryEntry>();
      for (const item of [...(serverHistory || []), ...this._localHistory]) {
        if (hasSnapshotError(item)) continue;
        merged.set(this._historyKey(item), this._normalizeHistoryItem(item));
      }
      return [...merged.values()];
    }

    errorHistory(): TransferActivityItem[] {
      return this._localErrors.map((entry) => ({
        ...entry,
        status: 'error',
        error: entry.error || entry.partsState?.find((p) => p.error)?.error || 'Falha na transferência',
      }));
    }

    private _historyKey(item: TransferActivityItem | TransferSnapshot): string {
      if (item.id != null) return `id:${item.id}`;
      const ts = ('ts' in item ? item.ts : null) ?? ('finishedAt' in item ? item.finishedAt : null) ?? '';
      return `${item.name || item.path || ''}:${ts}`;
    }

    private _buildMap(items: TransferActivityItem[]): Map<string, TransferSnapshot> {
      const map = new Map<string, TransferSnapshot>();
      for (const item of items) map.set(this._itemKey(item), this._snapshotItem(item));
      return map;
    }

    private _itemKey(item: TransferActivityItem): string {
      if (item && item.id != null) return String(item.id);
      return `${item.type || ''}:${item.name || ''}:${item.started || ''}`;
    }

    private _snapshotItem(item: TransferActivityItem): TransferSnapshot {
      const snap: TransferSnapshot = {
        id: item.id,
        type: item.type || '',
        name: item.name || item.path || 'arquivo',
        path: item.path || '',
        done: item.done || 0,
        total: item.total || item.done || 0,
        hash: item.hash || item.sha256 || '',
        started: item.started || null,
      };
      if (item.phase) snap.phase = item.phase;
      if (item.error) snap.error = item.error;
      if (Array.isArray(item.partsState)) snap.partsState = item.partsState.map((part) => ({ ...part }));
      return snap;
    }

    private _hasMembershipChanged(currentMap: Map<string, TransferSnapshot>): boolean {
      if (currentMap.size !== this._previousActive.size) return true;
      for (const key of currentMap.keys()) if (!this._previousActive.has(key)) return true;
      return false;
    }

    private _recordFinished(currentMap: Map<string, TransferSnapshot>, serverHistory?: TransferActivityItem[]): void {
      for (const [key, prev] of this._previousActive.entries()) {
        if (!currentMap.has(key)) this._appendCompleted(key, prev, serverHistory);
      }
    }

    private _appendError(key: string, prev: TransferSnapshot): void {
      if (prev.id != null && this._localErrors.some((h) => h.id === prev.id)) return;
      this._localErrors.push({ ...prev, id: prev.id ?? key, ts: Date.now() });
      if (this._localErrors.length > MAX_ERROR_HISTORY_ITEMS) this._localErrors = this._localErrors.slice(-MAX_ERROR_HISTORY_ITEMS);
    }

    private _appendCompleted(key: string, prev: TransferSnapshot, serverHistory?: TransferActivityItem[]): void {
      if (this._cancelledKeys.has(key) || (prev.id != null && this._cancelledKeys.has(String(prev.id)))) {
        this._cancelledKeys.delete(key);
        if (prev.id != null) this._cancelledKeys.delete(String(prev.id));
        return;
      }
      if (hasSnapshotError(prev)) {
        this._appendError(key, prev);
        return;
      }
      if (Array.isArray(serverHistory)) {
        const matched = serverHistory.find((item) =>
          (prev.id != null && item.id === prev.id) ||
          (Boolean(item.path) && item.path === prev.path && item.started === prev.started),
        );
        if (!matched) {
          return;
        }
        if (hasSnapshotError(matched)) {
          this._appendError(key, { ...prev, error: matched.error || prev.error });
          return;
        }
      } else if (prev.phase === 'recebendo' || prev.phase === 'aguardando-cripto' || (prev.total > 0 && prev.done < prev.total)) {
        return;
      }
      if (prev.id != null && this._localHistory.some((h) => h.id === prev.id)) return;
      const size = prev.total || prev.done || 0;
      this._localHistory.push({ ...prev, id: prev.id ?? key, done: size, total: size, ts: Date.now() });
      if (this._localHistory.length > MAX_HISTORY_ITEMS) this._localHistory = this._localHistory.slice(-MAX_HISTORY_ITEMS);
    }

    private _normalizeHistoryItem(item: TransferActivityItem | TransferSnapshot): TransferHistoryEntry {
      const ts = ('ts' in item ? item.ts : null) ?? ('finishedAt' in item ? item.finishedAt : null) ?? null;
      return {
        id: item.id,
        type: item.type || 'concluído',
        name: item.name || item.path || 'arquivo',
        path: item.path || '',
        done: item.total || item.done || 0,
        total: item.total || item.done || 0,
        hash: item.hash || ('sha256' in item ? item.sha256 : '') || '',
        started: item.started ?? null,
        ts,
        doneFlag: true,
      };
    }
  }
}
