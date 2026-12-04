'use strict';
// Preview prewarm queue: warms the message cache and first/last chunks of media files.
import { TelegramStorage } from './storage';
import type { IndexNode, IndexPart, ChatRef } from '../index-store';
import type { PrewarmItem } from './protocol';
import { CHUNK_SIZE, PREWARM_FILE_RE, PREWARM_TAIL_RE, partCacheScope } from './protocol';
import { DEFAULT_TUNING } from '../tuning';

declare module './storage' {
  interface TelegramStorage {
    _collectPrewarmTargets(file: IndexNode): Array<{ part: IndexPart; o: number; enc: boolean }>;
    prewarm(files: IndexNode[]): void;
    _warmMessageCache(parts: IndexPart[]): Promise<void>;
    _fetchMessageBatch(ref: ChatRef | null, ids: number[]): Promise<void>;
    _processPrewarmItem(item: PrewarmItem): Promise<void>;
    _drainPrewarmQueue(): void;
  }
}

TelegramStorage.prototype._collectPrewarmTargets = function (this: TelegramStorage, file: IndexNode): Array<{ part: IndexPart; o: number; enc: boolean }> {
  if (!PREWARM_FILE_RE.test(file.path) || !file.parts || !file.parts.length) return [];
  const first = file.parts[0];
  const targets = [{ part: first, o: 0, enc: !!(first && first.encSize) }];
  const last = file.parts[file.parts.length - 1];
  const lastSize = last ? (last.encSize || last.size) : 0;
  if (PREWARM_TAIL_RE.test(file.path) && (lastSize || 0) > CHUNK_SIZE) {
    targets.push({ part: last, o: Math.floor(((lastSize || 1) - 1) / CHUNK_SIZE) * CHUNK_SIZE, enc: !!(last && last.encSize) });
  }
  return targets;
};

TelegramStorage.prototype.prewarm = function (this: TelegramStorage, files: IndexNode[]): void {
  if (!this.previews || this.tuning.prewarmWorkers <= 0) return;
  const fresh: PrewarmItem[] = [];
  for (const file of files.slice(0, this.tuning.prewarmMaxFiles)) {
    for (const target of this._collectPrewarmTargets(file)) {
      const key = `${this._previewKey(target.part, target.enc)}@${target.o}`;
      if (this._queuedPreviewKeys.has(key)) continue;
      this._queuedPreviewKeys.add(key);
      fresh.push({ ...target, k: key });
    }
  }
  if (!fresh.length) return;
  this._prewarmQueue = fresh.concat(this._prewarmQueue).slice(0, this.tuning.prewarmMaxQueue);
  this._warmMessageCache(fresh.map((x) => x.part)).catch(() => {}).finally(() => this._drainPrewarmQueue());
};

TelegramStorage.prototype._warmMessageCache = async function (this: TelegramStorage, parts: IndexPart[]): Promise<void> {
  const groups = new Map<string, { ref: ChatRef | null; ids: number[] }>();
  for (const pt of parts) {
    const ref = pt.chat || null;
    const ck = `${partCacheScope(ref)}:${pt.msgId}`;
    const cached = this._msgCache.get(ck);
    if (cached && Date.now() - cached.at < (this.tuning ?? DEFAULT_TUNING).msgCacheTtlMs) continue;
    const groupKey = JSON.stringify(ref);
    if (!groups.has(groupKey)) groups.set(groupKey, { ref, ids: [] });
    groups.get(groupKey)!.ids.push(pt.msgId);
  }
  for (const { ref, ids } of groups.values()) {
    await this._fetchMessageBatch(ref, ids);
  }
};

TelegramStorage.prototype._fetchMessageBatch = async function (this: TelegramStorage, ref: ChatRef | null, ids: number[]): Promise<void> {
  const scope = partCacheScope(ref);
  const batch = this.tuning.prewarmBatch;
  for (let i = 0; i < ids.length; i += batch) {
    const msgs = await this.client.getMessages(this._peerFor(ref), { ids: ids.slice(i, i + batch) });
    for (const m of msgs) {
      if (m && m.media && (m.media.document || m.media.photo)) {
        this._msgCache.set(`${scope}:${m.id}`, { msg: m, at: Date.now() });
      }
    }
  }
};

TelegramStorage.prototype._processPrewarmItem = async function (this: TelegramStorage, item: PrewarmItem): Promise<void> {
  const buf = await this._trecho(item.part, item.o, {}, item.enc);
  if (item.o !== 0 || item.enc) return;
  const extra = this._recordPeRegion(item.part, buf)
    .map((o) => ({ part: item.part, o, enc: false, k: `${this._previewKey(item.part, false)}@${o}` }))
    .filter((y) => !this._queuedPreviewKeys.has(y.k));
  extra.forEach((y) => this._queuedPreviewKeys.add(y.k));
  this._prewarmQueue = extra.concat(this._prewarmQueue);
};

TelegramStorage.prototype._drainPrewarmQueue = function (this: TelegramStorage): void {
  while (this._prewarmActive < this.tuning.prewarmWorkers && this._prewarmQueue.length) {
    const item = this._prewarmQueue.shift()!;
    this._prewarmActive++;
    this._processPrewarmItem(item)
      .catch(() => {})
      .finally(() => {
        this._prewarmActive--;
        this._queuedPreviewKeys.delete(item.k);
        this._drainPrewarmQueue();
      });
  }
};