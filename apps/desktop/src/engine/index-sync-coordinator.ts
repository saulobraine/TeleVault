'use strict';
// Coordinates multi-device 3-way index merging, Telegram chat sync, and folder-channel sync.
import fs = require('node:fs');
import { createHash, randomUUID } from 'node:crypto';
import path = require('node:path');
import brand = require('../brand');
import { keyOf, norm } from '../index-store';
import { chatRefKey, importChats as importarConversas, listMissingMedia as listarFaltantes } from '../sync';
import { mergeIndex } from '../index-store/merge';
import { indexDocumentFingerprint } from '../index-store/version';
import type { MergeConflict, MetaConflict } from '../index-store/merge';
import { FolderErrorRegistry } from './sync-folder-errors';
import type { IndexStore, IndexNode, IndexPart, ChatRef, FolderChannelEntry, SyncChatEntry, IndexMeta, IndexJson } from '../index-store';
import type { TelegramStorage, DialogEntry, FindIndexResult } from '../telegram';
import type { EngineConfig } from './engine-types';

export interface CoordinatorFolders {
  list(): Array<{ chave: string; path: string; title: string; off: boolean; apagado: boolean; arquivos: number; bytes: number }>;
  topLevelFolder(path: unknown): string | null;
  entryFor(top: string | null): FolderChannelEntry | null;
  folderMap(): Record<string, FolderChannelEntry>;
  processPending(): Promise<void>;
  detectChannels(): Promise<void>;
  importChannels(): Promise<number>;
  verifyDeleted(): Promise<void>;
  reactivate(key: string): FolderChannelEntry;
  pause(key: string): FolderChannelEntry;
  pending: Set<string>;
}

export interface CoordinatorServer {
  _deleteOrphans(parts: IndexPart[]): Promise<void>;
}

/** A dialog row that carries an opt-in flag, as written by listDialogs(). */
export type SyncDialogEntry = DialogEntry & { on?: boolean; jaSincronizada?: boolean };

export interface MergeConflictSideSummary {
  present: boolean;
  path?: string;
  nodeType?: 'file' | 'dir';
  size?: number;
  mtime?: number;
}

interface MergeReviewSnapshot {
  id: string;
  remoteMsgId: number;
  baseFingerprint: string;
  localFingerprint: string;
  remoteFingerprint: string;
  capturedAt: number;
}

export interface MergeReviewStatus {
  id: string;
  capturedAt: number;
  stale: boolean;
}

export interface MergeReviewValidation {
  valid: boolean;
  reason: 'review-missing' | 'review-mismatch' | 'base-changed' | 'local-changed' | 'remote-changed' | null;
}

export type MergeConflictChoice = 'keep-local' | 'accept-remote';

export type MergeConflictResolutionResult =
  | { status: 'pending'; remaining: string[] }
  | { status: 'resolved'; remaining: [] }
  | { status: 'stale'; reason: MergeReviewValidation['reason'] }
  | { status: 'unsupported'; reason: 'unsupported-conflict' | 'invalid-choice' }
  | { status: 'not-found'; reason: 'conflict-not-found' };

interface PendingMergeChoice {
  choice: MergeConflictChoice;
}

export interface MergeConflictReviewItem {
  path: string;
  kind: 'file' | 'dir' | 'meta';
  type: string;
  local: MergeConflictSideSummary;
  remote: MergeConflictSideSummary;
}

export interface IndexSyncCoordinatorDeps {
  dataDir: string;
  index: IndexStore;
  pastas: CoordinatorFolders;
  getConfig: () => EngineConfig;
  saveConfig: (cfg: EngineConfig) => void;
  getTg: () => TelegramStorage | null;
  getServer: () => CoordinatorServer | null;
  getMasterKey: () => Buffer | null;
  setRemoteLockedIndex: (remote: FindIndexResult | null) => void;
  isStopping: () => boolean;
  serial: <T>(fn: () => Promise<T>) => Promise<T>;
  log: (...args: unknown[]) => void;
  emit: () => void;
  audit: (type: string, detail: string, meta: Record<string, unknown>) => void;
}


function cloneIndexDocument(document: IndexJson | null): IndexJson {
  return document ? JSON.parse(JSON.stringify(document)) as IndexJson : { nodes: [], meta: {} };
}

function replaceDocumentNode(document: IndexJson, conflictPath: string, node: IndexNode | null): void {
  const nodeKey = keyOf(conflictPath);
  const nodes = (document.nodes || []).filter((entry) => keyOf(entry.path) !== nodeKey);
  if (node) nodes.push(JSON.parse(JSON.stringify(node)) as IndexNode);
  document.nodes = nodes;
}

function readIndexDiskSnapshot(index: IndexStore): IndexJson | null {
  try {
    return JSON.parse(fs.readFileSync(index.filePath(), 'utf8')) as IndexJson;
  } catch {
    return null;
  }
}

async function restoreIndexSnapshot(index: IndexStore, snapshot: IndexJson): Promise<void> {
  const diskBase = readIndexDiskSnapshot(index);
  if (!diskBase) {
    index.fromJSON(snapshot);
    return;
  }
  const diskAlreadyMatches = indexDocumentFingerprint(diskBase) === indexDocumentFingerprint(snapshot);
  index.restoreFromJSON(snapshot, diskBase);
  if (!diskAlreadyMatches) {
    await index.saveNow();
    await index.flushSave();
  }
}

export class IndexSyncCoordinator {
  deps: IndexSyncCoordinatorDeps;
  syncPromise: Promise<unknown> | null;
  syncProgress: Record<string, unknown> | null;
  lastCheckAt: number | null;
  missingMedia: Record<string, unknown> | null;
  private _missingRewind: Map<string, number> | null;
  mergeBlocked: { paths: string[]; at: number } | null;
  mergeConflictDetails: MergeConflictReviewItem[] | null;
  private _mergeReviewSnapshot: MergeReviewSnapshot | null;
  private _pendingMergeChoices: Map<string, PendingMergeChoice>;
  folderErrors: FolderErrorRegistry;
  private _baseCache: IndexJson | null | undefined;
  private _writeBaseChain: Promise<void>;

  constructor(deps: IndexSyncCoordinatorDeps) {
    this.deps = deps;
    this.syncPromise = null;
    this.syncProgress = null;
    this.lastCheckAt = null;
    this.missingMedia = null;
    this._missingRewind = null;
    this.mergeBlocked = null;
    this.mergeConflictDetails = null;
    this._mergeReviewSnapshot = null;
    this._pendingMergeChoices = new Map();
    this.folderErrors = new FolderErrorRegistry();
    this._baseCache = undefined;
    this._writeBaseChain = Promise.resolve();
  }

  baseIndexPath(): string {
    return path.join(this.deps.dataDir, brand.baseIndexFileName);
  }

  readBase(): IndexJson | null {
    if (this._baseCache !== undefined) return this._baseCache;
    try {
      this._baseCache = JSON.parse(fs.readFileSync(this.baseIndexPath(), 'utf8')) as IndexJson;
      return this._baseCache;
    } catch {
      this._baseCache = null;
      return null;
    }
  }

  async readBaseAsync(): Promise<IndexJson | null> {
    if (this._baseCache !== undefined) return this._baseCache;
    try {
      const raw = await fs.promises.readFile(this.baseIndexPath(), 'utf8');
      this._baseCache = JSON.parse(raw) as IndexJson;
      return this._baseCache;
    } catch {
      this._baseCache = null;
      return null;
    }
  }

  writeBase(json: IndexJson): void {
    this._baseCache = json;
    const filePath = this.baseIndexPath();
    const payload = JSON.stringify(json);
    this._writeBaseChain = this._writeBaseChain
      .then(() => fs.promises.writeFile(filePath, payload))
      .catch(() => {});
  }

  /** Persist a new merge base atomically and surface failures to the caller. */
  async writeBaseConfirmed(json: IndexJson): Promise<void> {
    const filePath = this.baseIndexPath();
    const temporaryPath = `${filePath}.tmp-${randomUUID()}`;
    const payload = JSON.stringify(json);
    const write = this._writeBaseChain.then(async () => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      try {
        await fs.promises.writeFile(temporaryPath, payload, { flag: 'wx' });
        await fs.promises.rename(temporaryPath, filePath);
      } catch (error) {
        await fs.promises.unlink(temporaryPath).catch(() => {});
        throw error;
      }
    });
    this._writeBaseChain = write.then(() => {}, () => {});
    await write;
    this._baseCache = json;
  }

  async flushBase(): Promise<void> {
    await this._writeBaseChain;
  }

  folderChaveForPath(filePath: string): string {
    const normalized = keyOf(filePath);
    let best: { chave: string; path: string } | null = null;
    for (const folder of this.deps.pastas.list()) {
      const folderKey = keyOf(folder.path);
      const matches = normalized === folderKey || normalized.startsWith(`${folderKey}/`);
      if (!matches) continue;
      if (!best || folderKey.length > keyOf(best.path).length) best = folder;
    }
    if (best) return best.chave;
    return '/';
  }

  recordFolderToken(chave: string, token: string): void {
    this.folderErrors.recordToken(chave, token);
  }

  clearFolderError(chave: string): void {
    this.folderErrors.clear(chave);
  }

  // Fase B (cutover): o mergeIndex discriminado e o unico caminho. A flag
  // TELEVAULT_MERGE_V2 foi removida — os dois ramos ja chamavam mergeIndex e
  // mesclarIndices so sobrevivia num ternario inalcançavel; blocked aborta
  // fail-closed sem descartar nada, ready aplica o document.
  applyRemote(remote: FindIndexResult): boolean {
    const { index } = this.deps;
    const cfg = this.deps.getConfig();
    const localJson = index.toJSON();
    const outcome = mergeIndex(this.readBase(), localJson, remote.data);
    if (outcome.status === 'blocked') {
      const baseJson = this.readBase();
      const capturedAt = Date.now();
      const baseFingerprint = indexDocumentFingerprint(baseJson);
      const localFingerprint = indexDocumentFingerprint(localJson);
      const remoteFingerprint = indexDocumentFingerprint(remote.data);
      const reviewDigest = createMergeReviewId(remote.msgId, baseFingerprint, localFingerprint, remoteFingerprint);
      this._pendingMergeChoices.clear();
      this._mergeReviewSnapshot = {
        id: reviewDigest,
        remoteMsgId: remote.msgId,
        baseFingerprint,
        localFingerprint,
        remoteFingerprint,
        capturedAt,
      };
      this.mergeConflictDetails = buildMergeConflictReviewItems(outcome.conflicts, outcome.metaConflicts);
      this.mergeBlocked = {
        paths: this.mergeConflictDetails.map((conflict) => conflict.path),
        at: capturedAt,
      };
      for (const conflictPath of this.mergeBlocked.paths) {
        this.folderErrors.record(this.folderChaveForPath(conflictPath), 'merge-conflict-blocked');
      }
      this.deps.log(`Índice remoto bloqueado por conflitos de merge; publicação travada: ${this.mergeBlocked.paths.join(', ')}`);
      this.deps.audit('INDEX_MERGE_V2_BLOCKED', this.mergeBlocked.paths.length + ' conflito(s) bloqueado(s)', {
        conflicts: outcome.conflicts.map((c) => ({ path: c.path, type: c.type })),
        metaConflicts: outcome.metaConflicts.map((c) => ({ path: c.path, type: c.type })),
      });
      this.deps.emit();
      return false;
    }
    this.mergeBlocked = null;
    this.mergeConflictDetails = null;
    this._mergeReviewSnapshot = null;
    this._pendingMergeChoices.clear();
    this.folderErrors.clearByCode('merge-conflict-blocked');
    this.folderErrors.clearByCode('remote-index-locked');
    const json = (outcome as { document: IndexJson }).document;
    const beforeCount = index.stats().files;
    index.fromJSON(json);
    index.saveNow();
    // P1-2 (sitio sincrono): applyRemote/facade sao booleanos sincronos; nao aguardar aqui (quebraria a API/testes). O flush e iniciado e o erro e nomeado; o proximo saveNow/flushSave do chamador async persiste. Callers async criticos devem await flushSave apos applyRemote.
    index.flushSave?.().catch((e) => this.deps.log('Falha ao persistir indice apos applyRemote:', (e as Error).message));
    if (remote.data) this.writeBase(remote.data);
    cfg.lastBackupMsgId = remote.msgId;
    if (index.liveMeta().vault) cfg.vault = index.liveMeta().vault;
    this.deps.saveConfig(cfg);
    const igualAoRemoto = json.rev === Math.max(localJson.rev || 0, remote.data?.rev || 0);
    if (!igualAoRemoto) index.changed();
    const delta = index.stats().files - beforeCount;
    this.deps.log(`Mudanças de outro computador aplicadas (${delta >= 0 ? '+' : ''}${delta} arquivos).`);
    this.deps.emit();
    return true;
  }

  /**
   * Apply a conflict-free remote merge transactionally. The local index is
   * durable before the merge base and remote checkpoint can advance. A failed
   * local write restores the in-memory snapshot and leaves base/config intact.
   */
  async applyRemoteTransactional(remote: FindIndexResult): Promise<boolean> {
    if (!remote.data) return false;
    const { index } = this.deps;
    const localBefore = cloneIndexDocument(index.toJSON());
    const baseBefore = this.readBase();
    const outcome = mergeIndex(baseBefore, localBefore, remote.data);
    if (outcome.status === 'blocked') return this.applyRemote(remote);

    const cfg = this.deps.getConfig();
    const configBefore = JSON.parse(JSON.stringify(cfg)) as EngineConfig;
    let baseCommitted = false;
    try {
      index.fromJSON(outcome.document);
      await index.saveNow();
      await index.flushSave();
      await this.writeBaseConfirmed(remote.data);
      baseCommitted = true;
      cfg.lastBackupMsgId = remote.msgId;
      if (index.liveMeta().vault) cfg.vault = index.liveMeta().vault;
      this.deps.saveConfig(cfg);
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      try {
        await restoreIndexSnapshot(index, localBefore);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      if (baseCommitted) {
        try {
          if (baseBefore) {
            await this.writeBaseConfirmed(baseBefore);
          } else {
            await fs.promises.unlink(this.baseIndexPath()).catch((unlinkError: unknown) => {
              if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
            });
            this._baseCache = null;
          }
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      for (const key of Object.keys(cfg)) {
        if (!Object.prototype.hasOwnProperty.call(configBefore, key)) delete (cfg as Record<string, unknown>)[key];
      }
      Object.assign(cfg, configBefore);
      try { this.deps.saveConfig(configBefore); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `Falha ao aplicar merge remoto e rollback incompleto: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      throw error;
    }

    this.mergeBlocked = null;
    this.mergeConflictDetails = null;
    this._mergeReviewSnapshot = null;
    this._pendingMergeChoices.clear();
    this.folderErrors.clearByCode('merge-conflict-blocked');
    this.folderErrors.clearByCode('remote-index-locked');
    this.deps.audit('INDEX_MERGE_V2_APPLIED', 'Merge remoto persistido localmente antes do checkpoint', {
      remoteMsgId: remote.msgId,
      files: index.stats().files,
    });
    this.deps.emit();
    return true;
  }

  fetchChanges(): Promise<boolean> {
    return this.deps.serial(async () => {
      if (this.deps.getConfig().syncPaused === true) return false;
      const tg = this.deps.getTg();
      if (!tg || !tg.peer) return false;
      const cfg = this.deps.getConfig();
      const remote = await tg.findLatestIndex(cfg.lastBackupMsgId, this.deps.getMasterKey());
      this.lastCheckAt = Date.now();
      if (!remote || remote.same) { this.deps.emit(); return false; }
      if (remote.locked) {
        this.deps.setRemoteLockedIndex(remote);
        for (const folder of this.deps.pastas.list()) {
          this.folderErrors.record(folder.chave, 'remote-index-locked');
        }
        this.deps.emit();
        return false;
      }
      // A remote index was found, but a blocked merge was not applied.
      // Keep the boolean contract aligned with the actual state transition.
      return this.applyRemoteTransactional(remote);
    });
  }

  mergeReviewStatus(): MergeReviewStatus | null {
    const snapshot = this._mergeReviewSnapshot;
    if (!snapshot) return null;
    const currentBaseFingerprint = indexDocumentFingerprint(this.readBase());
    const currentLocalFingerprint = indexDocumentFingerprint(this.deps.index.toJSON());
    return {
      id: snapshot.id,
      capturedAt: snapshot.capturedAt,
      stale: currentBaseFingerprint !== snapshot.baseFingerprint
        || currentLocalFingerprint !== snapshot.localFingerprint,
    };
  }

  /**
   * Fetch the current remote index and validate a review under the same serial
   * section used by sync. This is intentionally read-only: callers may use the
   * result as a precondition, but must keep any future mutation in this section.
   */
  validateLatestMergeReview(reviewId: unknown): Promise<MergeReviewValidation> {
    return this.deps.serial(async () => {
      const tg = this.deps.getTg();
      if (!tg || !tg.peer) return this.validateMergeReview(reviewId, null);
      const remote = await tg.findLatestIndex(this.deps.getConfig().lastBackupMsgId, this.deps.getMasterKey());
      return this.validateMergeReview(reviewId, remote);
    });
  }

  /**
   * Resolve one supported file conflict against the latest remote snapshot.
   * Decisions are staged in memory and the full three-way merge is recomputed
   * after every choice. No index/base/checkpoint write occurs until every
   * conflict is resolved and the merged document is ready.
   */
  resolveLatestMergeConflict(
    reviewId: unknown,
    conflictPath: unknown,
    choice: unknown,
  ): Promise<MergeConflictResolutionResult> {
    return this.deps.serial(async () => {
      if (typeof conflictPath !== 'string' || !conflictPath.trim()) {
        return { status: 'not-found', reason: 'conflict-not-found' };
      }
      if (choice !== 'keep-local' && choice !== 'accept-remote') {
        return { status: 'unsupported', reason: 'invalid-choice' };
      }
      const tg = this.deps.getTg();
      if (!tg || !tg.peer) return { status: 'stale', reason: 'remote-changed' };
      const cfg = this.deps.getConfig();
      const remote = await tg.findLatestIndex(cfg.lastBackupMsgId, this.deps.getMasterKey());
      const validation = this.validateMergeReview(reviewId, remote);
      if (!validation.valid) {
        this._pendingMergeChoices.clear();
        return { status: 'stale', reason: validation.reason };
      }
      if (!remote?.data) return { status: 'stale', reason: 'remote-changed' };

      const base = this.readBase();
      const localBefore = cloneIndexDocument(this.deps.index.toJSON());
      const initial = mergeIndex(base, localBefore, remote.data);
      if (initial.status !== 'blocked') {
        return { status: 'not-found', reason: 'conflict-not-found' };
      }
      const requestedPath = keyOf(conflictPath);
      const requested = initial.conflicts.find((entry) => keyOf(entry.path) === requestedPath);
      if (!requested) {
        const isMetaConflict = initial.metaConflicts.some((entry) => keyOf(entry.path) === requestedPath);
        return isMetaConflict
          ? { status: 'unsupported', reason: 'unsupported-conflict' }
          : { status: 'not-found', reason: 'conflict-not-found' };
      }

      const isSupported = (conflict: MergeConflict): boolean => {
        if ((conflict.type === 'modify-modify' || conflict.type === 'create-create')
          && !conflict.destination
          && conflict.local?.type === 'file'
          && conflict.remote?.type === 'file') return true;
        if (conflict.type === 'delete-modify' && !conflict.destination) {
          const survivingNode = conflict.local || conflict.remote;
          if (survivingNode?.type !== 'file') return false;
          const baseNode = base?.nodes?.find((node) =>
            node && typeof node.path === 'string' && keyOf(node.path) === keyOf(conflict.path));
          return baseNode?.type === 'file'
            && typeof baseNode.fileId === 'string'
            && baseNode.fileId.trim().length > 0
            && survivingNode.fileId === baseNode.fileId;
        }
        if (conflict.type === 'rename-collision') {
          if (!conflict.source || !conflict.path || keyOf(conflict.source) === keyOf(conflict.path)
            || conflict.local?.type !== 'file' || conflict.remote?.type !== 'file') return false;
          const baseNode = base?.nodes?.find((node) =>
            node && typeof node.path === 'string' && keyOf(node.path) === keyOf(conflict.source as string));
          if (baseNode?.type !== 'file' || typeof baseNode.fileId !== 'string' || !baseNode.fileId.trim()) return false;
          const localIsMove = conflict.local.fileId === baseNode.fileId;
          const remoteIsMove = conflict.remote.fileId === baseNode.fileId;
          const localOccupantHasIdentity = typeof conflict.local.fileId === 'string'
            && conflict.local.fileId.trim().length > 0 && !localIsMove;
          const remoteOccupantHasIdentity = typeof conflict.remote.fileId === 'string'
            && conflict.remote.fileId.trim().length > 0 && !remoteIsMove;
          return localIsMove !== remoteIsMove
            && (localIsMove ? remoteOccupantHasIdentity : localOccupantHasIdentity);
        }
        if ((conflict.type !== 'move-modify' && conflict.type !== 'move-move')
          || !conflict.source || !conflict.destination
          || conflict.local?.type !== 'file' || conflict.remote?.type !== 'file') return false;
        const baseNode = base?.nodes?.find((node) =>
          node && typeof node.path === 'string' && keyOf(node.path) === keyOf(conflict.source as string));
        if (baseNode?.type !== 'file' || typeof baseNode.fileId !== 'string' || !baseNode.fileId.trim()) return false;
        const affectedKeys = new Set([conflict.source, conflict.path, conflict.destination].map((value) => keyOf(value)));
        return conflict.local.fileId === baseNode.fileId
          && conflict.remote.fileId === baseNode.fileId
          && affectedKeys.has(keyOf(conflict.local.path))
          && affectedKeys.has(keyOf(conflict.remote.path));
      };
      if (!isSupported(requested)) {
        return { status: 'unsupported', reason: 'unsupported-conflict' };
      }

      const choices = new Map(this._pendingMergeChoices);
      choices.set(requestedPath, { choice });
      const localWorking = cloneIndexDocument(localBefore);
      const remoteWorking = cloneIndexDocument(remote.data);
      for (const [pathKey, pending] of choices) {
        const conflict = initial.conflicts.find((entry) => keyOf(entry.path) === pathKey);
        if (!conflict || !isSupported(conflict)) {
          this._pendingMergeChoices.clear();
          return { status: 'stale', reason: 'local-changed' };
        }
        if (conflict.type === 'rename-collision' || conflict.type === 'move-modify' || conflict.type === 'move-move') {
          if (!conflict.source) return { status: 'unsupported', reason: 'unsupported-conflict' };
          const selectedDocument = pending.choice === 'keep-local' ? localBefore : remote.data;
          const affectedPaths = [conflict.source, conflict.path, conflict.destination]
            .filter((value): value is string => typeof value === 'string')
            .filter((value, index, values) =>
              values.findIndex((candidate) => keyOf(candidate) === keyOf(value)) === index);
          for (const affectedPath of affectedPaths) {
            const selectedNode = (selectedDocument.nodes || []).find((node) =>
              node && typeof node.path === 'string' && keyOf(node.path) === keyOf(affectedPath)) || null;
            replaceDocumentNode(localWorking, affectedPath, selectedNode);
            replaceDocumentNode(remoteWorking, affectedPath, selectedNode);
          }
          continue;
        }
        const selected = pending.choice === 'keep-local' ? conflict.local : conflict.remote;
        if (!selected && conflict.type !== 'delete-modify') {
          return { status: 'unsupported', reason: 'unsupported-conflict' };
        }
        replaceDocumentNode(localWorking, conflict.path, selected);
        replaceDocumentNode(remoteWorking, conflict.path, selected);
      }

      const recomputed = mergeIndex(base, localWorking, remoteWorking);
      if (recomputed.status === 'blocked') {
        this._pendingMergeChoices = choices;
        this.mergeConflictDetails = buildMergeConflictReviewItems(recomputed.conflicts, recomputed.metaConflicts);
        this.mergeBlocked = { paths: this.mergeConflictDetails.map((entry) => entry.path), at: Date.now() };
        this.folderErrors.clearByCode('merge-conflict-blocked');
        for (const remainingPath of this.mergeBlocked.paths) {
          this.folderErrors.record(this.folderChaveForPath(remainingPath), 'merge-conflict-blocked');
        }
        this.deps.emit();
        return { status: 'pending', remaining: this.mergeBlocked.paths };
      }

      // Keep the complete decision set recoverable if any durable write fails.
      this._pendingMergeChoices = choices;
      const index = this.deps.index;
      const baseBefore = base ? cloneIndexDocument(base) : null;
      const configBefore = JSON.parse(JSON.stringify(cfg)) as EngineConfig;
      let baseCommitted = false;
      try {
        index.fromJSON(recomputed.document);
        await index.saveNow();
        await index.flushSave();
        await this.writeBaseConfirmed(remote.data);
        baseCommitted = true;
        cfg.lastBackupMsgId = remote.msgId;
        if (index.liveMeta().vault) cfg.vault = index.liveMeta().vault;
        this.deps.saveConfig(cfg);
      } catch (error) {
        const rollbackErrors: unknown[] = [];
        try {
          await restoreIndexSnapshot(index, localBefore);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
        if (baseCommitted) {
          try {
            if (baseBefore) {
              await this.writeBaseConfirmed(baseBefore);
            } else {
              await fs.promises.unlink(this.baseIndexPath()).catch((unlinkError: unknown) => {
                if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
              });
              this._baseCache = null;
            }
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        for (const key of Object.keys(cfg)) {
          if (!Object.prototype.hasOwnProperty.call(configBefore, key)) delete (cfg as Record<string, unknown>)[key];
        }
        Object.assign(cfg, configBefore);
        try { this.deps.saveConfig(configBefore); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
        if (rollbackErrors.length > 0) {
          throw new AggregateError(
            [error, ...rollbackErrors],
            `Falha ao resolver conflito e rollback incompleto: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        throw error;
      }

      this.mergeBlocked = null;
      this.mergeConflictDetails = null;
      this._mergeReviewSnapshot = null;
      this._pendingMergeChoices.clear();
      this.folderErrors.clearByCode('merge-conflict-blocked');
      this.folderErrors.clearByCode('remote-index-locked');
      this.deps.audit('INDEX_MERGE_CONFLICT_RESOLVED', 'Resolução individual persistida após recomposição integral', {
        remoteMsgId: remote.msgId,
        resolvedCount: choices.size,
        files: index.stats().files,
      });
      this.deps.emit();
      return { status: 'resolved', remaining: [] };
    });
  }

  /**
   * Compare-and-swap guard for a future conflict decision.
   * Callers must fetch the latest remote index inside the coordinator serial
   * section and pass that exact result; this method never mutates the index.
   */
  validateMergeReview(reviewId: unknown, remote: FindIndexResult | null): MergeReviewValidation {
    const snapshot = this._mergeReviewSnapshot;
    if (!snapshot) return { valid: false, reason: 'review-missing' };
    if (typeof reviewId !== 'string' || reviewId !== snapshot.id) {
      return { valid: false, reason: 'review-mismatch' };
    }
    if (indexDocumentFingerprint(this.readBase()) !== snapshot.baseFingerprint) {
      return { valid: false, reason: 'base-changed' };
    }
    if (indexDocumentFingerprint(this.deps.index.toJSON()) !== snapshot.localFingerprint) {
      return { valid: false, reason: 'local-changed' };
    }
    if (!remote || remote.same || remote.locked || !remote.data
      || remote.msgId !== snapshot.remoteMsgId
      || indexDocumentFingerprint(remote.data) !== snapshot.remoteFingerprint) {
      return { valid: false, reason: 'remote-changed' };
    }
    return { valid: true, reason: null };
  }

  syncInfo(): Record<string, unknown> {
    const sy = this.deps.index.liveMeta().sync || {};
    const chats = Object.values((sy.chats || {}) as Record<string, SyncChatEntry>);
    const cfg = this.deps.getConfig();
    return {
      rodando: !!this.syncPromise,
      progresso: this.syncProgress || null,
      ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length,
      auto: cfg.syncAuto !== false,
      pausado: cfg.syncPaused === true,
      ultimaBusca: this.lastCheckAt || null,
      pastas: this.deps.pastas.list(),
      pastasCanais: cfg.pastasCanais === true,
      faltantesSync: this.missingMedia || null,
      mergeBlocked: this.mergeBlocked,
      mergeConflicts: this.mergeConflictDetails,
      mergeReview: this.mergeReviewStatus(),
      errosPorPasta: this.folderErrors.snapshot(),
    };
  }

  async listMissingSync(opts: { maxPorConversa?: number } = {}): Promise<Record<string, unknown>> {
    const tg = this.deps.getTg();
    if (!tg) throw new Error('Conecte ao Telegram primeiro.');
    const chats = Object.values((this.deps.index.liveMeta().sync?.chats || {}) as Record<string, SyncChatEntry>)
      .filter((c) => c.on)
      .map((c) => ({ ...c, title: c.title || 'Conversa' }));
    const list: typeof chats = [...chats];
    if (this.deps.getConfig().pastasCanais === true) {
      for (const entry of Object.values((this.deps.index.liveMeta().pastas || {}) as Record<string, FolderChannelEntry>)) {
        if (entry && !entry.off && entry.ref) {
          list.push({ key: `pasta:${entry.path}`, title: entry.title || entry.path, ref: entry.ref, lastId: entry.lastId || 0 });
        }
      }
    }
    const res = await listarFaltantes(tg, this.deps.index, list, { maxPorConversa: opts.maxPorConversa });
    this.missingMedia = res;
    this.deps.emit();
    return res;
  }

  async listDialogs(): Promise<SyncDialogEntry[]> {
    const tg = this.deps.getTg();
    if (!tg) throw new Error('Conecte ao Telegram primeiro.');
    const folderIds = new Set(Object.values((this.deps.index.liveMeta().pastas || {}) as Record<string, FolderChannelEntry>).map((e) => String(e.ref.id)));
    const list: SyncDialogEntry[] = (await tg.listDialogs()).filter((c) => !(c.ref.type === 'channel' && folderIds.has(String(c.ref.id))));
    const saved = this.deps.index.liveMeta().sync?.chats;
    for (const c of list) {
      const s = saved?.[c.key];
      c.on = s ? !!s.on : (!saved && (c.kind === 'salvas' || c.criador));
      c.jaSincronizada = !!(s && s.lastId);
    }
    return list;
  }

  saveSync(opts: { conversas?: SyncDialogEntry[]; auto?: boolean }): Record<string, unknown> {
    const conversas = validateSyncDialogEntries(opts.conversas);
    const meta = this.deps.index.liveMeta();
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    if (opts.auto !== undefined) {
      const cfg = this.deps.getConfig();
      cfg.syncAuto = !!opts.auto;
      this.deps.saveConfig(cfg);
    }
    this.deps.index.changed();
    return this.syncInfo();
  }

  async _executeSync(): Promise<number> {
    if (this.deps.getConfig().syncPaused === true) {
      this.deps.log('Sincronização pausada: ciclo ignorado até retomar.');
      this.deps.emit();
      return 0;
    }
    await this.fetchChanges().catch((e) => this.deps.log('Não consegui buscar mudanças:', (e as Error).message));
    this._applyMissingRewind();
    if (this.deps.getConfig().pastasCanais === true) {
      await this.runFolderCycle(true).catch((e) => this.deps.log('Pastas:', (e as { errorMessage?: string }).errorMessage || (e as Error).message));
    }
    const chats = Object.values((this.deps.index.liveMeta().sync?.chats || {}) as Record<string, SyncChatEntry>)
      .filter((c) => c.on)
      .map((c) => ({ ...c, title: c.title || 'Conversa' }));
    if (!chats.length) {
      const liveMeta = this.deps.index.liveMeta();
      liveMeta.sync = liveMeta.sync || {};
      liveMeta.sync.ultimo = Date.now();
      this.deps.index.changed();
      return 0;
    }
    const tg = this.deps.getTg();
    if (!tg) return 0;
    this.deps.log(`Sincronizando ${chats.length} conversa(s)...`);
    this.deps.emit();
    const count = await importarConversas(tg, this.deps.index, chats, {
      log: this.deps.log,
      progresso: (pr) => { this.syncProgress = pr; this.deps.emit(); },
      cancelado: () => this.deps.isStopping(),
    });
    const liveMeta = this.deps.index.liveMeta();
    liveMeta.sync = liveMeta.sync || {};
    liveMeta.sync.ultimo = Date.now();
    this.missingMedia = null;
    this.deps.index.changed();
    this.deps.log(`Sincronização concluída: ${count} arquivo(s) novo(s) na unidade (pasta Telegram).`);
    return count;
  }

  private _applyMissingRewind(): void {
    if (!this._missingRewind?.size) return;
    const meta = this.deps.index.liveMeta();
    for (const chat of Object.values((meta.sync?.chats || {}) as Record<string, SyncChatEntry>)) {
      if (!chat.ref) continue;
      const rewindTo = this._missingRewind.get(chatRefKey(chat.ref));
      if (rewindTo !== undefined) {
        const current = Number(chat.lastId) || 0;
        chat.lastId = current > 0 ? Math.min(current, rewindTo) : rewindTo;
      }
    }
    for (const folder of Object.values((meta.pastas || {}) as Record<string, FolderChannelEntry>)) {
      if (!folder?.ref) continue;
      const rewindTo = this._missingRewind.get(chatRefKey(folder.ref));
      if (rewindTo !== undefined) {
        const current = Number(folder.lastId) || 0;
        folder.lastId = current > 0 ? Math.min(current, rewindTo) : rewindTo;
      }
    }
    this._missingRewind = null;
    this.deps.index.changed();
  }

  syncMissingNow(): Promise<number> {
    if (this.syncPromise) return Promise.reject(new Error('A sincronização já está em andamento.'));
    if (this.deps.getConfig().syncPaused === true) return Promise.reject(new Error('Retome a sincronização antes de buscar arquivos faltantes.'));
    if (!this.deps.getTg()) return Promise.reject(new Error('Conecte ao Telegram primeiro.'));
    if (!this.missingMedia) return Promise.reject(new Error('Verifique os arquivos faltantes antes de sincronizar.'));
    const items = Array.isArray(this.missingMedia.itens) ? this.missingMedia.itens as Array<{ peerKey?: string; msgId?: number }> : [];
    if (!items.length) return Promise.resolve(0);
    const rewind = new Map<string, number>();
    for (const item of items) {
      if (!item.peerKey || !Number.isInteger(item.msgId) || Number(item.msgId) < 1) continue;
      const cursor = Number(item.msgId) - 1;
      rewind.set(item.peerKey, Math.min(rewind.get(item.peerKey) ?? Number.MAX_SAFE_INTEGER, cursor));
    }
    if (!rewind.size) return Promise.reject(new Error('A verificação não retornou referências válidas para os arquivos.'));
    this._missingRewind = rewind;
    return this.syncNow();
  }

  syncNow(): Promise<number> {
    if (this.syncPromise) return this.syncPromise as Promise<number>;
    this.syncPromise = this._executeSync()
      .catch((e) => {
        this.deps.log('Falha na sincronização:', (e as { errorMessage?: string }).errorMessage || (e as Error).message);
        throw e;
      })
      .finally(() => {
        this.syncPromise = null;
        this.syncProgress = null;
        this.deps.emit();
      });
    return this.syncPromise as Promise<number>;
  }

  runFolderCycle(complete: boolean): Promise<void> {
    if (this.deps.getConfig().pastasCanais !== true) return Promise.resolve();
    if (this.deps.getConfig().syncPaused === true) return Promise.resolve();
    return this.deps.serial(async () => {
      const tg = this.deps.getTg();
      if (!tg || !tg.peer) return;
      const meta = this.deps.index.liveMeta();
      if (!meta.pastasMigradas) {
        this._markTopFoldersForMigration();
        meta.pastasMigradas = true;
        this.deps.index.changed();
      }
      await this.deps.pastas.processPending();
      await this.deps.pastas.detectChannels();
      await this.deps.pastas.importChannels();
      if (complete) await this.deps.pastas.verifyDeleted();
      this.deps.emit();
    });
  }

  _markTopFoldersForMigration(): void {
    for (const node of this.deps.index.list('/')) {
      if (node.type !== 'dir') continue;
      const top = this.deps.pastas.topLevelFolder(node.path);
      if (top) this.deps.pastas.pending.add(top);
    }
  }

  reactivateFolder(key: string): Record<string, unknown> {
    const entry = this.deps.pastas.reactivate(key);
    this.deps.log(`Pasta ${entry.path} de volta na unidade (canal "${entry.title}").`);
    if (this.deps.getConfig().pastasCanais === true) this.runFolderCycle(false).catch(() => {});
    return this.syncInfo();
  }

  pauseFolder(key: string): Record<string, unknown> {
    const entry = this.deps.pastas.pause(key);
    this.deps.log(`Pasta ${entry.path} pausada (fora da unidade; canal "${entry.title}" preservado).`);
    return this.syncInfo();
  }

  async createFolderChannel(name: unknown): Promise<Record<string, unknown>> {
    const tg = this.deps.getTg();
    if (!tg || !tg.peer) throw new Error('Conecte ao Telegram antes de criar um canal de pasta.');
    const clean = validateFolderChannelName(name);
    const top = norm(`/${clean}`);
    const k = keyOf(top);
    const existing = this.deps.pastas.entryFor(top);
    if (existing && !existing.off) throw new Error(`A pasta ${top} já possui um canal privado mapeado.`);
    if (!this.deps.index.get(top)) this.deps.index.mkdirp(top);
    const ref = await tg.createChannel(clean);
    this.deps.pastas.folderMap()[k] = { path: top, title: clean, ref, lastId: 0, at: Date.now() };
    this.deps.index.changed();
    this.deps.audit('FOLDER_CHANNEL_CREATE', `Canal privado "${clean}" criado para ${top}`, { path: top, channelId: ref.id });
    this.deps.log(`Canal privado "${clean}" criado e mapeado em ${top}.`);
    this.deps.emit();
    return { path: top, title: clean, ref, sync: this.syncInfo() };
  }

  async deleteOrphans(parts: IndexPart[]): Promise<void> {
    const server = this.deps.getServer();
    if (server && parts && parts.length) await server._deleteOrphans(parts);
  }
}

function createMergeReviewId(remoteMsgId: number, baseFingerprint: string, localFingerprint: string, remoteFingerprint: string): string {
  const payload = JSON.stringify([remoteMsgId, baseFingerprint, localFingerprint, remoteFingerprint]);
  return `mr1:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}

function summarizeConflictNode(node: IndexNode | null): MergeConflictSideSummary {
  if (!node) return { present: false };
  return {
    present: true,
    path: node.path,
    nodeType: node.type,
    ...(typeof node.size === 'number' ? { size: node.size } : {}),
    ...(typeof node.mtime === 'number' ? { mtime: node.mtime } : {}),
  };
}

function buildMergeConflictReviewItems(
  conflicts: readonly MergeConflict[],
  metaConflicts: readonly MetaConflict[],
): MergeConflictReviewItem[] {
  const nodeItems: MergeConflictReviewItem[] = conflicts.map((conflict) => ({
    path: conflict.path,
    kind: conflict.local?.type ?? conflict.remote?.type ?? 'file',
    type: conflict.type,
    local: summarizeConflictNode(conflict.local),
    remote: summarizeConflictNode(conflict.remote),
  }));
  const metaItems: MergeConflictReviewItem[] = metaConflicts.map((conflict) => ({
    path: conflict.path,
    kind: 'meta',
    type: conflict.type,
    local: { present: conflict.local !== null && conflict.local !== undefined },
    remote: { present: conflict.remote !== null && conflict.remote !== undefined },
  }));
  return [...nodeItems, ...metaItems].sort((left, right) => keyOf(left.path).localeCompare(keyOf(right.path)));
}

function validateFolderChannelName(name: unknown): string {
  const clean = String(name || '').trim().replace(/^[/\\]+|[/\\]+$/g, '');
  if (!clean || clean === '.' || clean === '..' || /[/\\]/.test(clean)) {
    throw new Error('Informe um nome válido para a pasta/canal.');
  }
  if (clean.toLowerCase() === 'telegram') {
    throw new Error('O nome "Telegram" é reservado pelo sistema.');
  }
  return clean;
}

function validateSyncDialogEntries(entries: unknown): SyncDialogEntry[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) throw new Error('Lista de conversas inválida.');
  for (const entry of entries) validateSyncDialogEntry(entry);
  return entries as SyncDialogEntry[];
}

function validateSyncDialogEntry(entry: unknown): void {
  if (!entry || typeof entry !== 'object') throw new Error('Conversa inválida na lista de sincronização.');
  const dialog = entry as Partial<SyncDialogEntry>;
  if (typeof dialog.key !== 'string' || dialog.key === '') throw new Error('Conversa inválida na lista de sincronização.');
  if (typeof dialog.title !== 'string') throw new Error('Conversa inválida na lista de sincronização.');
  if (typeof dialog.kind !== 'string') throw new Error('Conversa inválida na lista de sincronização.');
  validateSyncChatRef(dialog.ref);
}

function validateSyncChatRef(ref: unknown): void {
  if (!ref || typeof ref !== 'object') throw new Error('Conversa inválida na lista de sincronização.');
  const chatRef = ref as ChatRef;
  if (typeof chatRef.type !== 'string' || chatRef.type === '') throw new Error('Conversa inválida na lista de sincronização.');
  if (chatRef.type === 'self') {
    if (chatRef.id !== undefined && typeof chatRef.id !== 'string' && typeof chatRef.id !== 'number') throw new Error('Conversa inválida na lista de sincronização.');
    return;
  }
  if (typeof chatRef.id !== 'string' && typeof chatRef.id !== 'number') throw new Error('Conversa inválida na lista de sincronização.');
}
