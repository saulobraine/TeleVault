'use strict';
// Preview prewarm queue: warms the message cache and first/last chunks of media files.
// Own module: the coordinator owns the queue state and receives every host
// capability (peer resolution, transport fetch, chunk download, PE scan,
// preview key) through PrewarmDeps. TelegramStorage composes it and keeps the
// historical method names as one-line delegations, so the public API is unchanged.
import type { IndexNode, IndexPart, ChatRef } from '../index-store';
import type { PrewarmItem, TgMessage } from './protocol';
import { CHUNK_SIZE, PREWARM_FILE_RE, PREWARM_TAIL_RE, partCacheScope } from './protocol';
import type { Tuning } from '../tuning';
import { DEFAULT_TUNING } from '../tuning';

export interface PrewarmDeps {
  hasPreviews: () => boolean;
  getTuning: () => Tuning;
  msgCache: Map<string, { msg: TgMessage; at: number }>;
  peerFor: (ref: ChatRef | null | undefined) => unknown;
  getMessages: (peer: unknown, ids: number[]) => Promise<TgMessage[]>;
  downloadChunk: (part: IndexPart, offset: number, enc: boolean) => Promise<Buffer>;
  recordPeRegion: (part: IndexPart, buf: Buffer) => number[];
  previewKey: (part: IndexPart, enc: boolean) => string;
}

// F4: message cache is only deleted on explicit message deletion today;
// entries otherwise live until process end. Sweep by the same TTL the
// reader uses for hits, plus a hard entry cap (oldest-inserted out).
// Expired/evicted entries only cost a refetch, never correctness.
export const MSG_CACHE_MAX_ENTRIES = 5000;

export class PrewarmCoordinator {
  private readonly deps: PrewarmDeps;
  private queue: PrewarmItem[] = [];
  private readonly queuedKeys: Set<string> = new Set();
  private activeCount = 0;

  constructor(deps: PrewarmDeps) {
    this.deps = deps;
  }

  collectTargets(file: IndexNode): Array<{ part: IndexPart; o: number; enc: boolean }> {
    if (!file || typeof file.path !== 'string' || !PREWARM_FILE_RE.test(file.path) || !file.parts || !file.parts.length) return [];
    const first = file.parts[0];
    const targets = [{ part: first, o: 0, enc: !!(first && first.encSize) }];
    const last = file.parts[file.parts.length - 1];
    const lastSize = last ? (last.encSize || last.size) : 0;
    if (PREWARM_TAIL_RE.test(file.path) && (lastSize || 0) > CHUNK_SIZE) {
      targets.push({ part: last, o: Math.floor(((lastSize || 1) - 1) / CHUNK_SIZE) * CHUNK_SIZE, enc: !!(last && last.encSize) });
    }
    return targets;
  }

  prewarm(files: IndexNode[]): void {
    const tuning = this.deps.getTuning();
    if (!this.deps.hasPreviews() || tuning.prewarmWorkers <= 0) return;
    const fresh: PrewarmItem[] = [];
    for (const file of files.slice(0, tuning.prewarmMaxFiles)) {
      for (const target of this.collectTargets(file)) {
        const key = this.deps.previewKey(target.part, target.enc) + '@' + target.o;
        if (this.queuedKeys.has(key)) continue;
        this.queuedKeys.add(key);
        fresh.push({ ...target, k: key });
      }
    }
    if (!fresh.length) return;
    this.enqueue(fresh);
    this.warmMessageCache(fresh.map((item) => item.part)).catch(() => {}).finally(() => this.drainQueue());
  }

  async warmMessageCache(parts: IndexPart[]): Promise<void> {
    const groups = new Map<string, { ref: ChatRef | null; ids: number[] }>();
    for (const pt of parts) {
      const ref = pt.chat || null;
      const ck = partCacheScope(ref) + ':' + pt.msgId;
      const cached = this.deps.msgCache.get(ck);
      if (cached && Date.now() - cached.at < (this.deps.getTuning() ?? DEFAULT_TUNING).msgCacheTtlMs) continue;
      const groupKey = JSON.stringify(ref);
      if (!groups.has(groupKey)) groups.set(groupKey, { ref, ids: [] });
      groups.get(groupKey)!.ids.push(pt.msgId);
    }
    for (const { ref, ids } of groups.values()) {
      await this.fetchMessageBatch(ref, ids);
    }
  }

  async fetchMessageBatch(ref: ChatRef | null, ids: number[]): Promise<void> {
    const scope = partCacheScope(ref);
    const batch = this.deps.getTuning().prewarmBatch;
    const ttlMs = (this.deps.getTuning() ?? DEFAULT_TUNING).msgCacheTtlMs;
    for (let i = 0; i < ids.length; i += batch) {
      const msgs = await this.deps.getMessages(this.deps.peerFor(ref), ids.slice(i, i + batch));
      for (const m of msgs) {
        if (m && m.media && (m.media.document || m.media.photo)) {
          this.deps.msgCache.set(scope + ':' + m.id, { msg: m, at: Date.now() });
        }
      }
      this._sweepMsgCache(Date.now(), ttlMs);
    }
  }

  private _sweepMsgCache(now: number, ttlMs: number): void {
    const cache = this.deps.msgCache;
    for (const [key, entry] of cache) {
      if (now - entry.at > ttlMs) cache.delete(key);
    }
    while (cache.size > MSG_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  async processItem(item: PrewarmItem): Promise<void> {
    const buf = await this.deps.downloadChunk(item.part, item.o, item.enc);
    if (item.o !== 0 || item.enc) return;
    const extra = this.deps.recordPeRegion(item.part, buf)
      .map((o) => ({ part: item.part, o, enc: false, k: this.deps.previewKey(item.part, false) + '@' + o }))
      .filter((y) => !this.queuedKeys.has(y.k));
    extra.forEach((y) => this.queuedKeys.add(y.k));
    this.enqueue(extra);
  }

  enqueue(items: PrewarmItem[]): void {
    const combined = items.concat(this.queue);
    this.queue = combined.slice(0, this.deps.getTuning().prewarmMaxQueue);
    for (const dropped of combined.slice(this.queue.length)) {
      this.queuedKeys.delete(dropped.k);
    }
  }

  drainQueue(): void {
    if (this.deps.getTuning().prewarmWorkers <= 0) {
      for (const dropped of this.queue) this.queuedKeys.delete(dropped.k);
      this.queue = [];
      return;
    }
    while (this.activeCount < this.deps.getTuning().prewarmWorkers && this.queue.length) {
      const item = this.queue.shift()!;
      this.activeCount++;
      this.processItem(item)
        .catch(() => {})
        .finally(() => {
          this.activeCount--;
          this.queuedKeys.delete(item.k);
          this.drainQueue();
        });
    }
  }
}
