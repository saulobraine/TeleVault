// Persistent journal of Telegram parts pending orphan deletion.
import crypto = require('node:crypto');
import fs = require('node:fs');
import path = require('node:path');
import { partTag } from '../index-store';
import type { ChatRef, IndexPart } from '../index-store';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseChatRef(value: unknown): ChatRef | null {
  if (!isPlainRecord(value)) return null;
  if (typeof value.type !== 'string') return null;
  return value as ChatRef;
}

function parseJournalPart(raw: unknown): IndexPart | null {
  if (!isPlainRecord(raw)) return null;
  if (!Number.isSafeInteger(raw.msgId) || (raw.msgId as number) <= 0) return null;
  const part: IndexPart = { msgId: raw.msgId as number };
  if (typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0) part.size = raw.size;
  if (typeof raw.encSize === 'number' && Number.isFinite(raw.encSize) && raw.encSize >= 0) part.encSize = raw.encSize;
  if (raw.chat !== undefined) {
    const chat = parseChatRef(raw.chat);
    if (!chat) return null;
    part.chat = chat;
  }
  if (raw.dono === true) part.dono = true;
  return part;
}

function sleepMs(durationMs: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, durationMs); });
}

// Cross-process lockfile (wave Onda 3, item 3): the in-process write chain
// below cannot serialize two OS processes sharing one journalDir — their
// read-modify-write interleave lost up to half the entries (probe: 15-18/30
// surviving). House pattern = IndexStore lock (index-store.ts:506 wx lockfile
// with pid:uuid:ts token + stale takeover): exclusive create, owner-checked
// release, stale takeover after 30s. Wait is bounded and NAMED — on timeout
// the caller gets OrphanJournalLockBusyError instead of a silent lost update.
const JOURNAL_LOCK_TIMEOUT_MS = 5000;
const JOURNAL_LOCK_RETRY_MS = 25;
const JOURNAL_LOCK_STALE_MS = 30000;

export class OrphanJournalLockBusyError extends Error {
  readonly code = 'orphan-journal-lock-busy';
  constructor(lockPath: string, timeoutMs: number) {
    super(`Journal de órfãos ocupado: não consegui adquirir ${lockPath} em ${timeoutMs}ms (outro processo está escrevendo); nenhuma entrada foi perdida em silêncio — tente de novo.`);
    this.name = 'OrphanJournalLockBusyError';
  }
}

function serializeJournalPart(part: IndexPart): IndexPart {
  const clean: IndexPart = { msgId: part.msgId };
  if (typeof part.size === 'number') clean.size = part.size;
  if (typeof part.encSize === 'number') clean.encSize = part.encSize;
  if (part.chat) clean.chat = part.chat;
  if (part.dono === true) clean.dono = true;
  return clean;
}

/**
 * Optional lock tuning (tests inject short windows; production defaults are
 * the JOURNAL_LOCK_* constants above — timeout 5s / stale 30s unchanged).
 */
export interface OrphanJournalLockOptions {
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
  /** Journal file name inside journalDir (default 'orphan-deletes.json'). */
  readonly fileName?: string;
}

export const ORPHAN_JOURNAL_FILE = 'orphan-deletes.json';

/** Append/discard journal: orphan parts awaiting deletion survive restarts until a sweep confirms them gone. */
export class OrphanDeleteJournal {
  readonly journalDir: string;
  readonly filePath: string;
  readonly shadowFilePath: string;
  private readonly corruptionLog: ((...args: unknown[]) => void) | null;
  private readonly _lockTimeoutMs: number;
  private readonly _lockStaleMs: number;

  constructor(journalDir: string, log?: ((...args: unknown[]) => void) | null, lockOptions?: OrphanJournalLockOptions) {
    this.journalDir = journalDir;
    this.filePath = path.join(journalDir, lockOptions?.fileName ?? ORPHAN_JOURNAL_FILE);
    // A sombra deriva do proprio filePath: dois journals no mesmo diretorio
    // (comum e pendencia de publicacao) nao podem escrever/apagar a sombra um
    // do outro nem misturar partes na recuperacao de corrupcao.
    this.shadowFilePath = `${this.filePath}.shadow`;
    this.corruptionLog = log ?? null;
    this._lockTimeoutMs = lockOptions?.lockTimeoutMs ?? JOURNAL_LOCK_TIMEOUT_MS;
    this._lockStaleMs = lockOptions?.lockStaleMs ?? JOURNAL_LOCK_STALE_MS;
  }

  private logCorruptedJournal(error: unknown): void {
    if (!this.corruptionLog) return;
    const message = error instanceof Error ? error.message : String(error);
    this.corruptionLog(`Não consegui ler o journal de órfãos (arquivo corrompido); tratando como vazio: ${message}`);
  }

  async load(): Promise<IndexPart[]> {
    // Cross-process read race (dev.40 hunt recurrence): a concurrent writer
    // holds the journal lock while its rename is in flight — the main file
    // can transiently read as unreadable/torn for THIS reader (Windows
    // rename window), and the previous code fell back to the shadow, which
    // legitimately lags one write behind: entries vanished from the merge.
    // Wait for the writer's lock to clear (named, bounded) and re-read the
    // main file before declaring corruption and touching memory/shadow.
    for (let attempt = 0; ; attempt++) {
      const first = await this._tryLoadMain();
      if (first !== 'retry') return first;
      if (attempt >= 2) break;
      if (await this._waitJournalLockClear()) continue;
      break;
    }
    return this._loadShadowFallback();
  }

  private async _tryLoadMain(): Promise<IndexPart[] | 'retry'> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') return [];
      this.logCorruptedJournal(err);
      return 'retry';
    }
    let parsed: unknown[] | null = null;
    try {
      const rawParsed = JSON.parse(raw) as unknown;
      if (Array.isArray(rawParsed)) {
        parsed = rawParsed;
      } else {
        this.logCorruptedJournal(new Error('journal não é uma lista de partes'));
      }
    } catch (err) {
      this.logCorruptedJournal(err);
    }
    if (parsed === null) return 'retry';
    return this._partsFromParsedEntries(parsed);
  }

  /** Bounded wait for a concurrent writer's lock to clear (dev.40 race). */
  private async _waitJournalLockClear(): Promise<boolean> {
    const deadline = Date.now() + this._lockTimeoutMs;
    for (;;) {
      try {
        await fs.promises.stat(this._lockPath());
      } catch {
        return true;
      }
      if (Date.now() >= deadline) return false;
      await sleepMs(JOURNAL_LOCK_RETRY_MS);
    }
  }

  /** Boot sweep: removes this journal's orphaned *.tmp files left by a crashed write; main and shadow are never touched. */
  async sweepOrphanTmpFiles(): Promise<{ arquivos: number; bytes: number }> {
    return this._serialized(() => this._sweepOrphanTmpFiles());
  }

  private async _sweepOrphanTmpFiles(): Promise<{ arquivos: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    let failures = 0;
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.journalDir);
    } catch {
      return { arquivos: files, bytes };
    }
    for (const name of entries) {
      if (!this._isJournalTmpName(name)) continue;
      const removedBytes = await this._removeJournalTmp(name);
      if (removedBytes < 0) {
        failures++;
        continue;
      }
      if (removedBytes > 0) {
        files++;
        bytes += removedBytes;
      }
    }
    if (failures) this.corruptionLog?.(`Não consegui remover ${failures} temporário(s) órfão(s) do journal na limpeza de boot; o próximo boot tenta de novo.`);
    if (files) this.corruptionLog?.(`Limpeza de temporários do journal: ${files} órfão(s) removido(s), ${bytes} byte(s) liberado(s).`);
    return { arquivos: files, bytes };
  }

  private _isJournalTmpName(name: string): boolean {
    // Prefixo pelo basename do PROPRIO journal: senao os .tmp do journal de
    // pendencia nunca sao varridos (a varredura roda por instancia).
    return name.startsWith(path.basename(this.filePath)) && name.endsWith('.tmp');
  }

  private async _removeJournalTmp(name: string): Promise<number> {
    const fullPath = path.join(this.journalDir, name);
    let size = 0;
    try {
      const fileStat = await fs.promises.stat(fullPath);
      if (!fileStat.isFile()) return 0;
      size = fileStat.size;
    } catch {
      return 0;
    }
    try {
      await fs.promises.rm(fullPath, { force: true });
    } catch {
      return -1;
    }
    return size;
  }

  private _partsFromParsedEntries(parsed: unknown[]): IndexPart[] {
    const parts: IndexPart[] = [];
    const seenTags = new Set<string>();
    let skippedEntries = 0;
    for (const rawPart of parsed) {
      const part = parseJournalPart(rawPart);
      if (!part) {
        skippedEntries++;
        continue;
      }
      const tag = partTag(part);
      if (seenTags.has(tag)) continue;
      seenTags.add(tag);
      parts.push(part);
    }
    if (skippedEntries > 0) {
      this.corruptionLog?.(`Journal de órfãos: ${skippedEntries} entrada(s) inválida(s) ignorada(s) na leitura.`);
    }
    return parts;
  }

  private _tryParseJournalText(raw: string): unknown[] | null {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async _loadShadowFallback(): Promise<IndexPart[]> {
    const memoryPayload = OrphanDeleteJournal.lastGoodPayloads.get(path.resolve(this.filePath));
    if (memoryPayload !== undefined) {
      const memoryParsed = this._tryParseJournalText(memoryPayload);
      if (memoryParsed !== null) {
        this.corruptionLog?.('Journal principal ilegível; usando a última cópia boa em memória.');
        return this._partsFromParsedEntries(memoryParsed);
      }
    }
    let shadowRaw: string;
    try {
      shadowRaw = await fs.promises.readFile(this.shadowFilePath, 'utf8');
    } catch {
      return [];
    }
    const shadowParsed = this._tryParseJournalText(shadowRaw);
    if (shadowParsed === null) {
      this.corruptionLog?.('Journal principal e sombra ilegíveis; tratando como vazio.');
      return [];
    }
    this.corruptionLog?.('Journal principal ilegível; usando a cópia sombra (pode estar uma escrita atrás).');
    return this._partsFromParsedEntries(shadowParsed);
  }

  async record(parts: readonly IndexPart[]): Promise<void> {
    if (!parts.length) return;
    await this._serialized(() => this._recordParts(parts));
  }

  private async _recordParts(parts: readonly IndexPart[]): Promise<void> {
    const mergedParts = await this.load();
    const seenTags = new Set(mergedParts.map((part) => partTag(part)));
    for (const part of parts) {
      const tag = partTag(part);
      if (seenTags.has(tag)) continue;
      seenTags.add(tag);
      mergedParts.push(part);
    }
    await this._write(mergedParts);
  }

  async discard(parts: readonly IndexPart[]): Promise<void> {
    if (!parts.length) return;
    await this._serialized(() => this._discardParts(parts));
  }

  private async _discardParts(parts: readonly IndexPart[]): Promise<void> {
    const droppedTags = new Set(parts.map((part) => partTag(part)));
    const keptParts = (await this.load()).filter((part) => !droppedTags.has(partTag(part)));
    await this._write(keptParts);
  }

  private static writeChains = new Map<string, Promise<void>>();

  private static lastGoodPayloads = new Map<string, string>();

  private async _serialized<T>(operation: () => Promise<T>): Promise<T> {
    const chainKey = path.resolve(this.filePath);
    const previousChain = OrphanDeleteJournal.writeChains.get(chainKey) ?? Promise.resolve();
    let releaseCurrentChain!: () => void;
    const currentChain = new Promise<void>((resolve) => {
      releaseCurrentChain = resolve;
    });
    const queuedChain = previousChain.then(() => currentChain);
    OrphanDeleteJournal.writeChains.set(chainKey, queuedChain);
    await previousChain.catch(() => {});
    try {
      // Cross-process exclusion OUTSIDE the in-process chain: two OS
      // processes never share the chain above. The lockfile serializes the
      // actual read-modify-write; load() stays lock-free (single-process
      // semantics unchanged for readers).
      const lock = await this._acquireJournalLock();
      const stopHeartbeat = this._startJournalLockHeartbeat(lock);
      try {
        return await operation();
      } finally {
        await stopHeartbeat();
        await this._releaseJournalLock(lock);
      }
    } finally {
      releaseCurrentChain();
      if (OrphanDeleteJournal.writeChains.get(chainKey) === queuedChain) {
        OrphanDeleteJournal.writeChains.delete(chainKey);
      }
    }
  }

  private _lockPath(): string {
    return `${this.filePath}.lock`;
  }

  private async _acquireJournalLock(): Promise<{ lockPath: string; token: string }> {
    await fs.promises.mkdir(this.journalDir, { recursive: true });
    const lockPath = this._lockPath();
    const deadline = Date.now() + this._lockTimeoutMs;
    for (;;) {
      const token = `${process.pid}:${crypto.randomUUID()}:${Date.now()}`;
      try {
        await fs.promises.writeFile(lockPath, token, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return { lockPath, token };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        // EPERM/EBUSY on the wx open (dev.44 attempt 3, hunt child 7300):
        // Windows returns transient permission errors under cross-process
        // contention on the lockfile. That is contention, not corruption —
        // enter the same named wait until the deadline (busy at the end),
        // never assume the lock and never surface the raw error.
        const isContention = code === 'EEXIST' || code === 'EPERM' || code === 'EBUSY';
        if (!isContention) throw error;
        if (code === 'EEXIST' && await this._takeOverStaleJournalLock(lockPath)) continue;
        if (Date.now() >= deadline) throw new OrphanJournalLockBusyError(lockPath, this._lockTimeoutMs);
        await sleepMs(JOURNAL_LOCK_RETRY_MS);
      }
    }
  }

  /** Liveness probe for takeover: signal 0 only, never delivers a signal. */
  private _pidIsAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM = process exists but owned by another user — still alive.
      return (err as { code?: unknown }).code === 'EPERM';
    }
  }

  private async _takeOverStaleJournalLock(lockPath: string): Promise<boolean> {
    let holderToken: string;
    try {
      holderToken = await fs.promises.readFile(lockPath, 'utf8');
    } catch {
      return false;
    }
    const holderTimestamp = Number(holderToken.slice(holderToken.lastIndexOf(':') + 1));
    if (!Number.isFinite(holderTimestamp)) return false;
    if (Date.now() - holderTimestamp <= this._lockStaleMs) return false;
    // Re-read-and-confirm (QA5 structural fix, criterion (a)): a single
    // stale read can catch a live holder mid-beat (async beat delayed by
    // loop starvation). Only assume if the token is STILL identical and
    // STILL stale after a short named interval — one retry interval is
    // enough for a beating holder to rewrite, and costs ~25ms on the
    // legitimate dead-holder path.
    //
    // Release escalation (dev.44 triple failure): when this process is
    // itself starved (release runner, 3rd consecutive suite), the holder's
    // beat can be delayed past BOTH reads by whole seconds — age alone
    // cannot distinguish "slow holder" from "dead holder" in that regime.
    // Before unlinking, probe holder liveness when the pid is ours to
    // signal: process.kill(pid, 0) alive => never assume, however stale
    // the token looks. Cost: one signal-0 syscall on the takeover path
    // only; dead-holder takeover latency unchanged (+25ms confirm).
    await sleepMs(JOURNAL_LOCK_RETRY_MS);
    let confirmed: string;
    try {
      confirmed = await fs.promises.readFile(lockPath, 'utf8');
    } catch {
      return false;
    }
    if (confirmed !== holderToken) return false;
    const confirmedTs = Number(confirmed.slice(confirmed.lastIndexOf(':') + 1));
    if (!Number.isFinite(confirmedTs)) return false;
    if (Date.now() - confirmedTs <= this._lockStaleMs) return false;
    const holderPid = Number(confirmed.slice(0, confirmed.indexOf(':')));
    if (Number.isInteger(holderPid) && holderPid > 0 && holderPid !== process.pid && this._pidIsAlive(holderPid)) {
      return false;
    }
    try {
      await fs.promises.unlink(lockPath);
      return true;
    } catch {
      return false;
    }
  }

  private async _releaseJournalLock(handle: { lockPath: string; token: string }): Promise<void> {
    try {
      if (await fs.promises.readFile(handle.lockPath, 'utf8') === handle.token) {
        await fs.promises.unlink(handle.lockPath);
      }
    } catch {
      // Lock already gone or taken over: releasing must never throw.
    }
  }

  /**
   * Token heartbeat (P2-1): rewrite the held token with a fresh timestamp
   * at stale/4 so a legitimate long holder is never taken over. Cleanup is
   * in the caller's finally (stop BEFORE release — see _serialized).
   */
  private _startJournalLockHeartbeat(handle: { lockPath: string; token: string }): () => Promise<void> {
    /**
     * Token heartbeat (P2-1): rewrite the held token with a fresh timestamp
     * at stale/4 so a legitimate long holder is never taken over. Cleanup
     * waits for an in-flight beat before releasing the owner token.
     */
    const intervalMs = Math.max(1, Math.floor(this._lockStaleMs / 4));
    // Keep the active promise to prevent overlapping beats and to let shutdown
    // await a pending write before _releaseJournalLock reads the final token.
    let beatInFlight: Promise<void> | null = null;
    const timer = setInterval(() => {
      if (beatInFlight) return;
      const beat = (async (): Promise<void> => {
        try {
          const current = await fs.promises.readFile(handle.lockPath, 'utf8');
          if (current !== handle.token) return;
          const prefix = handle.token.slice(0, handle.token.lastIndexOf(':') + 1);
          const fresh = `${prefix}${Date.now()}`;
          // Rewrite in place: never expose an unlink window to contenders.
          await fs.promises.writeFile(handle.lockPath, fresh, { encoding: 'utf8', mode: 0o600 });
          handle.token = fresh;
          // A second immediate write narrows the chance of a contender reading
          // a partial token while the filesystem is under load.
          const freshest = `${prefix}${Date.now()}`;
          await fs.promises.writeFile(handle.lockPath, freshest, { encoding: 'utf8', mode: 0o600 });
          handle.token = freshest;
        } catch {
          // Best effort: the stale window absorbs transient filesystem errors.
        }
      })();
      beatInFlight = beat.finally(() => { beatInFlight = null; });
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return async () => {
      clearInterval(timer);
      if (beatInFlight) await beatInFlight;
    };
  }
  private async _renameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
    const retryDelaysMs = [10, 30, 90, 180, 360];
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmpPath, targetPath);
        return;
      } catch (err) {
        const errorCode = (err as { code?: unknown }).code;
        const isTransientRenameBlock = errorCode === 'EPERM' || errorCode === 'EBUSY';
        if (!isTransientRenameBlock || attempt >= retryDelaysMs.length) throw err;
        await sleepMs(retryDelaysMs[attempt]);
      }
    }
  }

  private async _removeTmpAfterFailure(tmpPath: string, originalError: unknown): Promise<void> {
    const tmpRemoved = await fs.promises.rm(tmpPath, { force: true }).then(() => true, () => false);
    if (!tmpRemoved) {
      const originalMessage = (originalError as { message?: unknown }).message;
      throw Object.assign(
        new Error(`Não consegui gravar ${this.filePath} nem remover o temporário ${tmpPath}: ${String(originalMessage ?? originalError)}`),
        { code: (originalError as { code?: unknown }).code },
      );
    }
  }

  private async _removeShadowBestEffort(): Promise<void> {
    try {
      await fs.promises.rm(this.shadowFilePath, { force: true });
    } catch (err) {
      const originalMessage = (err as { message?: unknown }).message;
      this.corruptionLog?.(`Não consegui remover a sombra do journal de órfãos: ${String(originalMessage ?? err)}`);
    }
  }

  private async _writeShadowBestEffort(payload: string): Promise<void> {
    const tmpPath = `${this.shadowFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await this._renameWithRetry(tmpPath, this.shadowFilePath);
    } catch (err) {
      const tmpRemoved = await fs.promises.rm(tmpPath, { force: true }).then(() => true, () => false);
      const retainedNote = tmpRemoved ? '' : `; temporário retido em ${tmpPath}`;
      const originalMessage = (err as { message?: unknown }).message;
      this.corruptionLog?.(`Não consegui atualizar a sombra do journal de órfãos${retainedNote}: ${String(originalMessage ?? err)}`);
    }
  }

  private async _write(parts: readonly IndexPart[]): Promise<void> {
    if (!parts.length) {
      await fs.promises.rm(this.filePath, { force: true });
      OrphanDeleteJournal.lastGoodPayloads.delete(path.resolve(this.filePath));
      await this._removeShadowBestEffort();
      return;
    }
    await fs.promises.mkdir(this.journalDir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify(parts.map(serializeJournalPart));
    try {
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await this._renameWithRetry(tmpPath, this.filePath);
    } catch (err) {
      await this._removeTmpAfterFailure(tmpPath, err);
      throw err;
    }
    OrphanDeleteJournal.lastGoodPayloads.set(path.resolve(this.filePath), payload);
    await this._writeShadowBestEffort(payload);
  }
}
