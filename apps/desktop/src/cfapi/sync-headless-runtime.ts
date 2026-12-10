'use strict';
// Real headless (no Electron) local-to-cloud-only sync runtime for the CLI.
//
// Scope and guarantees:
//  - Upload-only milestone. cloud-to-local is a typed block: there is no safe
//    registered-provider (CFAPI) bridge outside the Electron app, so hydration
//    and placeholder creation are never attempted here.
//  - No Engine / ApplicationBootstrap / CFAPI registration / watchers / timers.
//    Ordinary local files are pushed through a throwaway loopback DriveServer ->
//    CfApiRemoteBridge PUT with expected-index-version CAS. That path is the only
//    validated channel; TelegramStorage is used solely as DriveServer storage.
//  - Old Telegram parts are preserved during PUT (preserveReplacedParts) and
//    journaled in finalize (success or definitive conflict) for a later sweep;
//    finalize never deletes inline, so a concurrent writer can never lose a live
//    part to a stale reference. Sweep re-derives the reference from the freshest
//    remote index. On an ambiguous outcome every part is retained inline too.
//  - Channel auto-delete is never mutated: preview never calls SetHistoryTTL and
//    execute performs a read-only TTL inspection, failing closed when active/unknown.
//  - SINGLE-WRITER / SERIALIZED CHANNEL ONLY. Telegram has no server-side
//    conditional index commit: fetch -> compare -> backup is not atomic, so an
//    external writer that publishes after our pre-publish fetch, but before our
//    backup, can be overwritten by a newer message that omits that change. This
//    runtime is safe only against concurrent editors of the same local IndexStore;
//    it must not be treated as multi-writer-safe and never rolls back destructively.

import crypto = require('node:crypto');
import fs = require('node:fs');
import os = require('node:os');
import path = require('node:path');
import * as brand from '../brand';
import * as cryptoMod from '../crypto';
import { IndexStore, partTag } from '../index-store';
import type { ChatRef, IndexJson, IndexNode, IndexPart } from '../index-store';
import { indexNodeVersionToken } from '../index-store/version';
import { mergeIndex } from '../index-store/merge';
import { TelegramStorage, inspectAutoDelete } from '../telegram';
import type { FindIndexResult, SavedChannel } from '../telegram';
import { DriveServer } from '../webdav/server';
import { CfApiRemoteBridge } from './upload-bridge';
import { openSafeFileViaHelper } from './safe-open-helper-client';
import type { SafeOpenHelperConfig } from './safe-open-helper-client';
import { SyncJobService } from './sync-jobs';
import type { SyncJobOperationResult, SyncJobSnapshot, SyncJobStartResult } from './sync-jobs';
import type { SyncMetadataProbe, SyncPlan, SyncPlanRequest, SyncPlannerSnapshot, SyncSnapshotEntry } from './sync-planner';
import { isExcludedPath } from './sync-exclude';
import { planPublication } from './sync-publish';
import { baseEntryFromIndexNode, diskEntryToSnapshotEntry, indexNodeEntry, localIndexEntryFromNode } from './sync-snapshot';
import type { TouchedUpload } from './sync-publish';
import { deleteOrphanParts } from '../webdav/orphans';
import { OrphanDeleteJournal } from '../webdav/orphan-journal';
import type { WebdavStorage } from '../webdav/types';
import { clampTransfers } from '../tuning';
import { readInstalledProfileReadOnly } from './sync-profile-read';
import { probeCloudFilesAncestorAsync, probeProfileFileSafetyAsync } from '../main/electron-user-data';

export class HeadlessSyncBlockedError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message || code);
    this.name = 'HeadlessSyncBlockedError';
    this.code = code;
  }
}

export type RootSafety = 'safe-local' | 'cloud-files' | 'unknown';

/** Minimal stat surface the headless runtime needs (injectable for tests). */
export interface HeadlessStat {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface LocalFileEntry {
  /** Canonical SyncRoot-relative path with forward slashes and no leading slash. */
  readonly path: string;
  readonly abs: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** Minimal Telegram surface used by the runtime (real TelegramStorage matches). */
export interface HeadlessTelegram {
  findLatestIndex(knownMsgId: number | null, masterKey: Buffer): Promise<FindIndexResult | null>;
  backupIndex(json: IndexJson, tmpDir: string, masterKey: Buffer, oldMsgId?: number | null): Promise<number>;
  deleteMessages?: (ids: number[], ref?: ChatRef | null) => Promise<void>;
  disconnect(): Promise<void>;
}

export type PublicationReport =
  | { readonly status: 'no-uploads' }
  | { readonly status: 'published'; readonly msgId: number; readonly touchedPaths: readonly string[] }
  | { readonly status: 'conflict'; readonly path: string; readonly reason: string }
  | { readonly status: 'ambiguous'; readonly reason: string };

import { Readable } from 'node:stream';

/**
 * A handle-bound, identity-checked file read. `stream` must be a Node Readable (not
 * necessarily fs.ReadStream) so a native helper can back it; `verify` resolves true only
 * after the helper confirms the same still-open handle is unchanged. The caller must not
 * commit the PUT body until `verify()` resolves true.
 */
export interface OpenedFile {
  readonly stream: Readable;
  readonly size: number;
  /** Confirms the source handle is unchanged after upload; false ⇒ do not publish. */
  verifyUnchanged(): Promise<boolean>;
}

/**
 * Returns a Readable that forwards every byte from `source` but withholds `'end'` until
 * `verify()` resolves. On failure it emits `'error'` (code EVERIFYFAILED), so the HTTP
 * PUT body aborts and the WebDAV layer rolls back before any IndexStore commit.
 */
export function gateStreamUntilVerified(source: Readable, verify: () => Promise<boolean>): Readable {
  const out = new Readable({ read() { source.resume(); } });
  let sourceEnded = false;
  source.on('data', (chunk: Buffer) => { if (!out.push(chunk)) source.pause(); });
  source.on('error', (err) => out.destroy(err));
  source.on('end', () => {
    if (sourceEnded) return;
    sourceEnded = true;
    verify().then(
      (ok) => {
        if (ok) { out.push(null); return; }
        out.destroy(Object.assign(new Error('local-file-mutated-during-upload'), { code: 'EVERIFYFAILED' }));
      },
      (err) => out.destroy(err instanceof Error ? err : new Error(String(err))),
    );
  });
  return out;
}

/** Native handle-bound safe-open capability injected into the upload factory. */
export type SafeOpenCapability = (canonicalRoot: string, absPath: string) => Promise<OpenedFile>;

export interface NativeSafeOpenOptions {
  /** Absolute path to the built '--stdio-v1' safe-open helper binary. */
  readonly helperPath: string;
  readonly timeoutMs?: number;
  readonly log?: (...args: unknown[]) => void;
  /** Injected spawn for tests; defaults to child_process.spawn in the helper client. */
  readonly spawnImpl?: SafeOpenHelperConfig['spawnImpl'];
  /** Injected existence check for tests; defaults to fs.existsSync in the helper client. */
  readonly existsSync?: SafeOpenHelperConfig['existsSync'];
}

/**
 * Mirrors the helper stream outcome into a single-use verification promise:
 * true only when the stream reaches EOF (the helper emits EOF solely after its
 * TELEVAULT-VERIFY ok), false on error or early close. Listeners attach eagerly
 * so the outcome is captured even if the first caller asks after EOF.
 */
function trackHelperVerification(stream: Readable): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    stream.once('end', () => settle(true));
    stream.once('error', () => settle(false));
    stream.once('close', () => settle(false));
  });
}

/**
 * Builds the production safeOpen capability from the native stdio helper.
 * A missing/unavailable helper rejects with code
 * 'headless-safe-open-capability-unavailable' (reason 'helper-missing') before
 * any spawn, so the core aborts the upload before the PUT and before any
 * IndexStore commit. CLI wiring (future wave, not done here): pass
 * 'safeOpen: createNativeSafeOpen({ helperPath, log })' to
 * createHeadlessUploadRuntime.
 */
export function createNativeSafeOpen(options: NativeSafeOpenOptions): SafeOpenCapability {
  return async (canonicalRoot: string, absPath: string): Promise<OpenedFile> => {
    const opened = await openSafeFileViaHelper({
      helperPath: options.helperPath,
      canonicalRoot,
      timeoutMs: options.timeoutMs,
      log: options.log,
      spawnImpl: options.spawnImpl,
      existsSync: options.existsSync,
    }, absPath);
    const verified = trackHelperVerification(opened.stream);
    return {
      stream: opened.stream,
      size: opened.size,
      verifyUnchanged: () => verified,
    };
  };
}

export interface HeadlessRuntimeCoreOptions {
  readonly syncRoot: string;
  readonly tempDir: string;
  /**
   * Durable checkpoint dir holding the orphan journal (`orphan-deletes.json`).
   * The journal MUST outlive this runtime/process: finalize journals in one
   * process and a later `sweep-orphans` process deletes. Defaults to
   * `<tempDir>/checkpoints` for tests/back-compat; production passes the
   * profile checkpoint dir so `cleanupTemp` never erases pending orphans.
   */
  readonly checkpointDir?: string;
  readonly masterKey: Buffer;
  /** Isolated IndexStore, already seeded with the merged base/local/remote view. */
  readonly index: IndexStore;
  readonly baseJson: IndexJson | null;
  readonly localJson: IndexJson | null;
  readonly telegram: HeadlessTelegram;
  readonly lstat: (target: string) => Promise<HeadlessStat>;
  readonly scanLocal: (root: string) => Promise<LocalFileEntry[]>;
  /** Sends one ordinary local file via DriveServer PUT with the CAS header. */
  readonly put: (absPath: string, expectedIndexVersion: string | null, opened: OpenedFile) => Promise<void>;
  /**
   * Opens `absPath` no-follow, verifies the opened handle's identity/root
   * containment (fstat must match the pre-open probe: dev/ino/size/mtime, regular
   * file, not a link/reparse point), and returns a single-use read stream bound to
   * that handle plus a post-upload stability check.
   * Throws `HeadlessSyncBlockedError('local-file-identity-changed')` on any mismatch.
   */
  readonly openRegularFile: (absPath: string) => Promise<OpenedFile>;
  readonly disposeResources: () => Promise<void>;
  readonly rootIdentity: { readonly dev: number; readonly ino: number } | null;
  /**
   * Intrinsic execute-mode enforcement: when false, `start()` throws a typed blocker so
   * no caller can launch an upload job that bypassed the factory's TTL/root gates.
   */
  readonly allowUploads: boolean;
  readonly log?: (...args: unknown[]) => void;
}

export interface HeadlessSyncRuntime {
  readonly syncRootPath: string;
  previewDryRun(request: SyncPlanRequest): Promise<{ status: 'ready'; items: Array<{ path: string; status: string; reason: string }> } | { status: 'busy' }>;
  preview(request: SyncPlanRequest): Promise<{ status: 'ready'; planId: string; planRevision: number; expiresAt: number; eligibleItems: number; plan: SyncPlan } | { status: 'busy' }>;
/** Current proven remote index revision, or null when it cannot be proven (locked/invalid/gone/root-changed/closed). */
  currentRemoteVersion(): Promise<number | null>;
  /** Deletes journaled orphan parts still unreferenced by the freshest remote index; failures stay journaled for the next sweep. */
  sweepOrphanDeletes(): Promise<void>;
  start(planId: string, planRevision: number): Promise<SyncJobStartResult>;
  getStatus(jobId: string): SyncJobSnapshot | null;
  cancel(jobId: string): SyncJobSnapshot | null;
  finalize(): Promise<PublicationReport>;
  close(): Promise<void>;
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  }
  return error instanceof Error ? error.name : 'Error';
}

function indexPathOf(relPath: string): string {
  return '/' + relPath;
}

/** Converts a canonical SyncRoot-relative path to an absolute path under the root. */
function resolveAbs(root: string, relPath: string): string {
  const abs = path.resolve(root, relPath.split('/').join(path.sep));
  const rootNorm = path.resolve(root).replace(/[\\/]+$/, '');
  const eq = process.platform === 'win32'
    ? abs.toLowerCase().startsWith(`${rootNorm.toLowerCase()}${path.sep}`)
    : abs.startsWith(`${rootNorm}${path.sep}`);
  if (abs !== rootNorm && !eq) throw new HeadlessSyncBlockedError('local-path-outside-sync-root');
  return abs;
}

function boundedJson(filePath: string): IndexJson | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > 64 * 1024 * 1024) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as IndexJson;
  } catch {
    return null;
  }
}

/**
 * Journals parts that a confirmed publication (or a definitive conflict) left
 * unreferenced, WITHOUT deleting them inline. Deleting against the publication
 * snapshot races a concurrent writer: Telegram has no server-side CAS on the
 * index, so a part live in a newer remote index could be erased. Orphans are
 * cheap and reversible; a wrong delete is not. The later sweep
 * ({@link sweepHeadlessOrphans}) re-derives the reference from the freshest
 * remote index at sweep time, which is safe by construction. Journal failures
 * are logged loudly and never change the publication outcome.
 */
export async function journalHeadlessOrphans(
  checkpointDir: string,
  candidates: readonly IndexPart[],
  log: (...args: unknown[]) => void,
): Promise<void> {
  if (!candidates.length) return;
  try {
    await new OrphanDeleteJournal(checkpointDir, log).record(candidates);
  } catch (err) {
    log('headless: NÃO consegui jornalizar partes órfãs; retenção registrada para sweep posterior:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Sweeps journaled orphan parts against a FRESH remote reference: deletes only
 * candidates still unreferenced by the newest remote index, discards successful
 * entries from the journal, and keeps failures for the next sweep. Never throws
 * for delete/journal failures (publication outcomes must not depend on cleanup).
 */
export async function sweepHeadlessOrphans(
  telegram: HeadlessTelegram,
  checkpointDir: string,
  tempDir: string,
  freshReferenceJson: IndexJson,
  log: (...args: unknown[]) => void,
): Promise<void> {
  const journal = new OrphanDeleteJournal(checkpointDir, log);
  let journaled: IndexPart[];
  try {
    journaled = await journal.load();
  } catch (err) {
    log('headless: sweep de órfãos não leu o journal:', err instanceof Error ? err.message : String(err));
    return;
  }
  if (!journaled.length) return;
  if (typeof telegram.deleteMessages !== 'function') {
    log(`headless: sweep adiado (deleteMessages ausente); ${journaled.length} parte(s) retidas no journal.`);
    return;
  }
  try {
    const referenceIndex = new IndexStore(path.join(tempDir, 'headless-reap-index.json'));
    referenceIndex.fromJSON(freshReferenceJson);
    const storage = { deleteMessages: telegram.deleteMessages } as unknown as WebdavStorage;
    const failedParts = await deleteOrphanParts(storage, referenceIndex, log, journaled);
    // deleteOrphanParts returns ONLY failures; "not failed" includes parts it
    // deliberately kept because the fresh reference still uses them. Discard
    // from the journal only parts actually deleted (attempted + not failed):
    // still-referenced candidates must stay journaled for a later sweep.
    const attemptedTags = new Set(
      journaled.filter((part) => !(part.chat && !part.dono) && !referenceIndex.usedTags().has(partTag(part)))
        .map((part) => partTag(part)),
    );
    const failedTags = new Set(failedParts.map((part) => partTag(part)));
    const succeededParts = journaled.filter(
      (part) => attemptedTags.has(partTag(part)) && !failedTags.has(partTag(part)),
    );
    if (succeededParts.length) {
      try {
        await journal.discard(succeededParts);
      } catch (err) {
        log('headless: sweep não atualizou o journal:', err instanceof Error ? err.message : String(err));
      }
    }
    if (failedParts.length > 0) {
      log(`headless: sweep: ${failedParts.length} parte(s) seguem retidas para a próxima varredura.`);
    }
  } catch (err) {
    log('headless: sweep de órfãos falhou:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Builds the headless runtime from already-provisioned deps. Kept side-effect free
 * beyond the injected adapters so tests can drive it with fakes (no network/FS).
 */
export function createHeadlessRuntimeCore(opts: HeadlessRuntimeCoreOptions): HeadlessSyncRuntime {
  const log = opts.log ?? (() => {});
  const root = opts.syncRoot;
  const masterKey = opts.masterKey;
  const allowUploads = opts.allowUploads === true;
  const checkpointDir = opts.checkpointDir ?? path.join(opts.tempDir, 'checkpoints');

  // Verify every vault keyCheck we can see (base/local). A remote snapshot is already
  // authenticated by decrypting the encrypted index; a plaintext remote has no keyCheck.
  // If a source carries a keyCheck that the master key fails, stop: publishing with it
  // would hash a wrong identity or drop vault meta.
  const keyChecks = [
    opts.baseJson?.meta?.vault?.keyCheck,
    opts.localJson?.meta?.vault?.keyCheck,
  ].filter((value): value is NonNullable<typeof value> => Boolean(value));
  for (const keyCheck of keyChecks) {
    if (!cryptoMod.verifyMasterKey(masterKey, keyCheck)) {
      throw new HeadlessSyncBlockedError('headless-master-key-mismatch', 'Master key does not match a local base/index vault keyCheck.');
    }
  }

  const baseNodes = Array.isArray(opts.baseJson?.nodes) ? opts.baseJson!.nodes! : [];
  const baseJson: IndexJson = opts.baseJson ?? { nodes: [], meta: {} };
  // Seed meta for the no-remote case so a first publication keeps the known vault
  // identity. Merge base and local so a present-but-vaultless local meta (e.g. `{}`)
  // cannot drop a base vault's salt/KDF metadata.
  const seedMeta = (() => {
    type Meta = NonNullable<IndexJson['meta']>;
    const baseMeta = opts.baseJson?.meta;
    const localMeta = opts.localJson?.meta;
    if (!baseMeta) return (localMeta ? JSON.parse(JSON.stringify(localMeta)) : {}) as Meta;
    if (!localMeta) return JSON.parse(JSON.stringify(baseMeta)) as Meta;
    const merged: Meta = { ...JSON.parse(JSON.stringify(baseMeta)), ...JSON.parse(JSON.stringify(localMeta)) };
    if (!merged.vault && baseMeta.vault) merged.vault = JSON.parse(JSON.stringify(baseMeta.vault));
    return merged;
  })();
  let remoteCache: { msgId: number; json: IndexJson } | null = null;
  const touched = new Map<string, TouchedUpload>();
  // Single-entry snapshot cache. The key proves every input that feeds the
  // snapshot (root identity, proven remote msgId/rev, disk scan fingerprints,
  // local index content, base nodes). Any missing proof disables the cache
  // entirely and falls back to rebuilding exactly like before (fail-closed).
  let snapshotCache: { key: string; snapshot: SyncPlannerSnapshot } | null = null;

  async function fetchRemote(): Promise<{ msgId: number; json: IndexJson }> {
    const result = await opts.telegram.findLatestIndex(remoteCache ? remoteCache.msgId : null, masterKey);
    if (!result) {
      if (remoteCache && remoteCache.msgId) throw new HeadlessSyncBlockedError('headless-remote-index-disappeared');
      return { msgId: 0, json: { nodes: [], meta: JSON.parse(JSON.stringify(seedMeta)) as IndexJson['meta'] } };
    }
    if (result.locked) throw new HeadlessSyncBlockedError('headless-remote-index-locked');
    if (result.same) {
      if (!remoteCache || remoteCache.msgId !== result.msgId) throw new HeadlessSyncBlockedError('headless-remote-index-invalid');
      return remoteCache;
    }
    if (!result.data || !Array.isArray(result.data.nodes) || !Number.isSafeInteger(result.msgId)) {
      throw new HeadlessSyncBlockedError('headless-remote-index-invalid');
    }
    remoteCache = { msgId: result.msgId, json: result.data };
    return remoteCache;
  }

  async function assertRootIdentity(): Promise<void> {
    if (!opts.rootIdentity) return;
    const stat = await opts.lstat(root).catch(() => null);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()
      || Number(stat.dev) !== opts.rootIdentity.dev || Number(stat.ino) !== opts.rootIdentity.ino) {
      throw new HeadlessSyncBlockedError('headless-sync-root-identity-changed');
    }
  }

  function hashEntryList(label: string, lines: Iterable<string>): string {
    const hash = crypto.createHash('sha256');
    hash.update(label);
    for (const line of lines) {
      hash.update(line);
      hash.update('\n');
    }
    return hash.digest('hex');
  }

  function snapshotCacheKey(
    remote: { msgId: number; json: IndexJson },
    disk: LocalFileEntry[],
  ): string | null {
    if (!opts.rootIdentity) return null;
    try {
      const diskHash = hashEntryList('disk', disk.map((entry) => `${entry.path}|${entry.size}|${entry.mtimeMs}`));
      const indexHash = hashEntryList('index', [...opts.index.nodes.values()].map(
        (node) => `${node.path}|${node.size}|${node.mtime}|${node.fileId ?? ''}|${indexNodeVersionToken(node)}`,
      ));
      const baseHash = hashEntryList('base', baseNodes.map(
        (node) => `${node.path}|${node.size}|${node.mtime}|${node.fileId ?? ''}|${indexNodeVersionToken(node)}`,
      ));
      return [
        root,
        `${opts.rootIdentity.dev}:${opts.rootIdentity.ino}`,
        String(remote.msgId),
        String(remote.json.rev ?? ''),
        diskHash,
        indexHash,
        baseHash,
      ].join('|');
    } catch {
      return null;
    }
  }

  async function buildSnapshot(): Promise<SyncPlannerSnapshot> {
    await assertRootIdentity();
    const remote = await fetchRemote();
    const disk = await opts.scanLocal(root);
    const cacheKey = snapshotCacheKey(remote, disk);
    if (cacheKey && snapshotCache && snapshotCache.key === cacheKey) {
      log('[headless] snapshot cache hit');
      return snapshotCache.snapshot;
    }

    const remoteEntries: SyncSnapshotEntry[] = (remote.json.nodes || [])
      .filter((node) => node.path !== '/')
      .map(indexNodeEntry);
    const localEntries: SyncSnapshotEntry[] = disk.map((entry) => diskEntryToSnapshotEntry({
      path: entry.path,
      type: 'file',
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      metadataKnown: true,
    }));
    const localIndexEntries: SyncSnapshotEntry[] = [...opts.index.nodes.values()]
      .filter((node) => node.path !== '/')
      .map(localIndexEntryFromNode);
    const baseEntries: SyncSnapshotEntry[] = baseNodes
      .filter((node) => node.path !== '/')
      .map(baseEntryFromIndexNode);
    const probes: SyncMetadataProbe[] = disk.map((entry) => ({
      path: entry.path,
      exists: true,
      isPlaceholder: false,
    }));

    const snapshot: SyncPlannerSnapshot = {
      syncRootPath: root,
      indexRevision: remote.msgId,
      remoteEntries,
      localEntries,
      localIndexEntries,
      baseEntries,
      probes,
      // No registered CFAPI provider outside the app: absent cloud paths are never materialized.
      placeholderCreateAtomic: false,
    };
    if (cacheKey) snapshotCache = { key: cacheKey, snapshot };
    return snapshot;
  }

  async function getPlaceholder(relPath: string): Promise<SyncMetadataProbe | null> {
    const abs = resolveAbs(root, relPath);
    const stat = await opts.lstat(abs).catch(() => null);
    if (!stat) return { path: relPath, exists: false, isPlaceholder: false };
    if (stat.isSymbolicLink() || !stat.isFile()) return { path: relPath, exists: true, isPlaceholder: true };
    return { path: relPath, exists: true, isPlaceholder: false };
  }

  function remoteNodeAt(relPath: string): IndexNode | null {
    if (!remoteCache) return null;
    const key = relPath.toLowerCase();
    return remoteCache.json.nodes?.find((node) => node.path.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() === key) ?? null;
  }

  async function uploadLocal(
    relPath: string,
    _kind: 'create' | 'change',
    expectedIndexVersion: string | null,
  ): Promise<SyncJobOperationResult> {
    let abs: string;
    try {
      abs = resolveAbs(root, relPath);
      await assertRootIdentity();
    } catch (error) {
      return { ok: false, error: errorCode(error) };
    }
    const stat = await opts.lstat(abs).catch(() => null);
    if (!stat || !stat.isFile()) {
      return { ok: false, error: stat?.isSymbolicLink() ? 'local-file-is-link' : 'local-file-not-ordinary' };
    }
    const expectedRemoteVersion = indexNodeVersionToken(remoteNodeAt(relPath));
    // Open once no-follow and bind the upload to that identity-checked handle; the
    // bridge streams from it and never reopens the path by name.
    let opened: OpenedFile;
    try {
      opened = await opts.openRegularFile(abs);
    } catch (error) {
      return { ok: false, error: errorCode(error) };
    }
    try {
      await opts.put(abs, expectedIndexVersion, opened);
    } catch (error) {
      opened.stream.destroy();
      const code = errorCode(error);
      if (code === 'EINDEXVERSIONCONFLICT') {
        return { ok: false, conflict: true, error: 'remote-version-conflict-at-put-commit' };
      }
      return { ok: false, error: code };
    }
    // The bytes are uploaded, but if the source changed in place during the read the
    // published index would describe stale content: refuse to record it (parts stay).
    if (!(await opened.verifyUnchanged())) {
      throw new HeadlessSyncBlockedError('local-file-mutated-during-upload');
    }
    const node = opts.index.get(indexPathOf(relPath));
    if (!node || node.type !== 'file') return { ok: false, error: 'post-put-index-missing' };
    touched.set(relPath.toLowerCase(), {
      path: indexPathOf(relPath),
      expectedVersion: expectedRemoteVersion,
      uploadedNode: node,
    });
    return { ok: true };
  }

  const jobs = new SyncJobService({
    getSnapshot: () => buildSnapshot(),
    uploadLocal,
    getPlaceholder,
    hydratePlaceholder: async () => { throw new HeadlessSyncBlockedError('headless-cloud-to-local-blocked'); },
  });

  function assertLocalToCloud(request: SyncPlanRequest): void {
    if (!request || request.direction !== 'local-to-cloud') {
      throw new HeadlessSyncBlockedError(
        'headless-cloud-to-local-blocked',
        'cloud-to-local requires a registered CFAPI provider; the headless CLI only performs local-to-cloud uploads.',
      );
    }
  }

  async function finalize(): Promise<PublicationReport> {
    if (touched.size === 0) return { status: 'no-uploads' };
    const touchedList = [...touched.values()];
    let remoteJson: IndexJson = { nodes: [], meta: JSON.parse(JSON.stringify(seedMeta)) as IndexJson['meta'] };
    try {
      const latest = await opts.telegram.findLatestIndex(remoteCache ? remoteCache.msgId : null, masterKey);
      if (!latest) {
        if (baseNodes.length > 0) return { status: 'ambiguous', reason: 'remote-index-disappeared' };
        // First publication: keep the known vault identity rather than dropping it.
        remoteJson = { nodes: [], meta: JSON.parse(JSON.stringify(seedMeta)) as IndexJson['meta'] };
      }
      if (latest?.locked) {
        return { status: 'ambiguous', reason: 'remote-index-locked' };
      }
      if (latest?.same) {
        if (!remoteCache) return { status: 'ambiguous', reason: 'remote-snapshot-unavailable' };
        remoteJson = remoteCache.json;
      }
      if (latest && !latest.same) {
        const data = latest.data;
        if (!data || !Array.isArray(data.nodes)) {
          return { status: 'ambiguous', reason: 'remote-snapshot-invalid' };
        }
        remoteJson = data;
      }
    } catch (error) {
      return { status: 'ambiguous', reason: errorCode(error) };
    }

    // Optimistic CAS: publish, then re-read the remote. If another writer
    // landed after our upload, re-plan onto their index and publish again
    // instead of silently winning by message-id order.
    let currentRemoteJson = remoteJson;
    for (let attempt = 0; attempt < 3; attempt++) {
      const plan = planPublication(currentRemoteJson, touchedList);
      if (plan.status === 'conflict') {
        // Definitive conflict: our uploaded parts were never published. Journal
        // them for the sweep (never delete inline against this snapshot: the
        // remote may already have advanced). Ambiguous outcomes retain all.
        await journalHeadlessOrphans(checkpointDir, touchedList.flatMap((item) => item.uploadedNode.parts ?? []), log);
        return { status: 'conflict', path: plan.path, reason: plan.reason };
      }

      let msgId: number;
      try {
        // oldMsgId null on purpose: headless publication only adds a new index and
        // never deletes the previous one (see the single-writer note at the top).
        msgId = await opts.telegram.backupIndex(plan.json, opts.tempDir, masterKey, null);
      } catch (error) {
        // Ambiguous: the new index may or may not have published. Keep every part.
        return { status: 'ambiguous', reason: errorCode(error) };
      }

      let verify: Awaited<ReturnType<typeof opts.telegram.findLatestIndex>>;
      try {
        verify = await opts.telegram.findLatestIndex(msgId, masterKey);
      } catch (error) {
        return { status: 'ambiguous', reason: errorCode(error) };
      }
      if (!verify || verify.same) {
        // Publication succeeded: this run must never publish the same touched set twice.
        remoteCache = { msgId, json: plan.json };
        touched.clear();
        const replacedParts = (currentRemoteJson.nodes ?? [])
          .filter((node) => plan.touchedPaths.includes(node.path))
          .flatMap((node) => node.parts ?? []);
        // Journal only: deleting here against plan.json would race a writer that
        // published after our verify and re-referenced these parts. The sweep
        // re-reads the freshest remote index before deleting anything.
        await journalHeadlessOrphans(checkpointDir, replacedParts, log);
        return { status: 'published', msgId, touchedPaths: plan.touchedPaths };
      }
      if (verify.locked || !verify.data || !Array.isArray(verify.data.nodes)) {
        return { status: 'ambiguous', reason: 'remote-changed-after-publish-unreadable' };
      }
      currentRemoteJson = verify.data;
      remoteCache = { msgId: verify.msgId, json: verify.data };
    }
    return { status: 'conflict', path: touchedList[0].path, reason: 'remote-changed-after-publish' };
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    try { await jobs.shutdown(); } catch { /* drain is best-effort */ }
    try { await opts.disposeResources(); } catch (error) { log('headless cleanup failed:', errorCode(error)); }
    masterKey.fill(0);
  }

  return {
    syncRootPath: root,
    async previewDryRun(request) {
      assertLocalToCloud(request);
      const result = await jobs.previewDryRun(request);
      if (result.status === 'busy') return result;
      return { status: 'ready', items: result.items.map(({ path: itemPath, status, reason }) => ({ path: itemPath, status, reason })) };
    },
    async preview(request) {
      assertLocalToCloud(request);
      const result = await jobs.preview(request);
      if (result.status === 'busy') return result;
      // Clone the plan: callers must not mutate the stored plan that start() revalidates.
      return { status: 'ready', planId: result.planId, planRevision: result.planRevision, expiresAt: result.expiresAt, eligibleItems: result.eligibleItems, plan: structuredClone(result.plan) };
    },
    start(planId, planRevision) {
      if (!allowUploads) {
        throw new HeadlessSyncBlockedError('headless-execute-mode-required', 'Upload jobs require --execute (allowUploads=true); preview must not start jobs.');
      }
      return jobs.start(planId, planRevision);
    },
    getStatus(jobId) {
      return jobs.getStatus(jobId);
    },
    cancel(jobId) {
      return jobs.cancel(jobId);
    },
    finalize,
    async currentRemoteVersion() {
      if (closed) return null;
      try {
        await assertRootIdentity();
        return (await fetchRemote()).msgId;
      } catch {
        return null;
      }
    },
    async sweepOrphanDeletes() {
      if (closed) return;
      try {
        await assertRootIdentity();
        const fresh = await opts.telegram.findLatestIndex(null, masterKey);
        if (!fresh || fresh.locked || !fresh.data || !Array.isArray(fresh.data.nodes)) {
          log('headless: sweep adiado (índice remoto não provado); órfãos retidos no journal.');
          return;
        }
        await sweepHeadlessOrphans(opts.telegram, checkpointDir, opts.tempDir, fresh.data, log);
      } catch (error) {
        log('headless: sweep de órfãos falhou:', errorCode(error));
      }
    },
    close,
  };
}

/** Walks the SyncRoot without following links; skips reparse points and excluded names. */
export async function scanLocalFiles(root: string): Promise<LocalFileEntry[]> {
  const out: LocalFileEntry[] = [];
  const walk = async (dir: string, relDir: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isExcludedPath(rel)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = await fs.promises.lstat(abs).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      out.push({ path: rel.replace(/\\/g, '/'), abs, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  };
  await walk(root, '');
  return out;
}

export interface RootSafetyDeps {
  readonly lstat: (target: string) => Promise<HeadlessStat>;
  readonly probe: (target: string) => Promise<RootSafety>;
}

/** Validates the canonical root and captures its identity. Fails closed on links/cloud/unknown. */
export async function assertHeadlessSyncRoot(
  rawRoot: string,
  deps: RootSafetyDeps,
): Promise<{ root: string; identity: { dev: number; ino: number } }> {
  if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) {
    throw new HeadlessSyncBlockedError('sync-root-invalid');
  }
  const resolved = path.resolve(rawRoot);
  const root = resolved.replace(/[\\/]+$/, '') || path.parse(resolved).root;
  if (process.platform === 'win32') {
    if (root.startsWith('\\\\') || !/^[a-zA-Z]:\\/.test(root)) throw new HeadlessSyncBlockedError('sync-root-invalid');
  }
  const stat = await deps.lstat(root).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new HeadlessSyncBlockedError('sync-root-not-safe-local');
  const safety = await deps.probe(root);
  if (safety !== 'safe-local') throw new HeadlessSyncBlockedError('sync-root-not-safe-local');
  return { root, identity: { dev: Number(stat.dev) || 0, ino: Number(stat.ino) || 0 } };
}

export interface HeadlessUploadFactoryOptions {
  readonly canonicalSyncRoot: string;
  readonly dataDir: string;
  readonly indexPath: string;
  readonly apiId: number;
  readonly apiHash: string;
  readonly session: string;
  readonly channel: SavedChannel | undefined;
  /** Explicit headless key source (env/plain config) or a key from {@link readInstalledProfileReadOnly}. */
  readonly masterKey: Buffer | null;
  readonly partSizeMib: number;
  /**
   * Gate for destructive work. false (preview) keeps construction side-effect free
   * regarding the channel: no TTL mutation, no fail-closed TTL check. true (execute)
   * requires read-only TTL to prove auto-delete is off, failing closed otherwise.
   */
  readonly allowUploads?: boolean;
  /**
   * Pre-validated index snapshots from the read-only helper (probe-checked before read).
   * When supplied, the factory uses them verbatim and never re-reads profile paths by
   * name, so a Cloud Files/reparse ancestor cannot trigger hydration.
   */
  readonly validatedBaseIndex?: IndexJson | null;
  readonly validatedLocalIndex?: IndexJson | null;
  /**
   * Optional native safe-open capability. When supplied (now or in future), it must
   * return a read stream whose handle is PROVEN beneath the canonical root without
   * following any reparse point / parent swap (e.g. Windows CreateFile with
   * FILE_FLAG_OPEN_REPARSE_POINT + GetFinalPathNameByHandle, or openat-per-component).
   * Absent it, execute fails closed on every platform: Node exposes no handle-bound
   * no-reparse open, so a path-based open cannot rule out a parent swap.
   * Production binding: {@link createNativeSafeOpen}.
   */
  readonly safeOpen?: SafeOpenCapability;
  /**
   * Read-only decryptor for safeStorage/DPAPI-protected profile secrets (`*Enc`).
   * Injected by the caller (Electron helper or test fake). When absent, a profile
   * carrying a protected secret fails closed; we never guess or use plaintext fallback.
   */
  readonly decryptProtected?: (base64Value: string) => string | null;
  /**
   * Simultaneous-upload ceiling for the throwaway loopback DriveServer pool,
   * clamped with the same clampTransfers semantics as the GUI
   * (engine-mount.ts). Absent => clampTransfers(undefined) = 4, never unlimited.
   * The CLI job executor is sequential today, so the pool ceiling only binds
   * if a caller ever drives concurrent PUTs in this process.
   */
  readonly transfersSimultaneas?: unknown;
  /**
   * Durable checkpoint dir for the orphan journal (`orphan-deletes.json`).
   * Defaults to `<dataDir>/checkpoints`. Must outlive tempDir: a later
   * `sweep-orphans` process reads it after this runtime has closed.
   */
  readonly checkpointDir?: string;
  readonly log?: (...args: unknown[]) => void;
}

async function cleanupTemp(tempDir: string): Promise<void> {
  await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

/** Identity fields that must match for a single physical file (NTFS dev+ino). */
function sameFileIdentity(a: { dev: number; ino: number; size: number; mtimeMs: number }, b: { dev: number; ino: number; size: number; mtimeMs: number }): boolean {
  return Number(a.dev) === Number(b.dev)
    && Number(a.ino) === Number(b.ino)
    && Number(a.size) === Number(b.size)
    && Number(a.mtimeMs) === Number(b.mtimeMs);
}

function isWithin(canonicalRoot: string, candidate: string): boolean {
  const root = canonicalRoot.replace(/[\\/]+$/, '');
  if (process.platform === 'win32') {
    const lc = candidate.toLowerCase();
    const lr = root.toLowerCase();
    return lc === lr || lc.startsWith(`${lr}${path.sep}`);
  }
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * Proves every component from the canonical root down to `absPath`'s parent is an
 * ordinary directory: lstat must not be a symlink and (on Windows) the fsutil tag
 * probe must report safe-local. Node Stats alone cannot see Cloud Files provider
 * reparse tags, so the fsutil probe is the only tag oracle without CFAPI access.
 */
async function assertPathChainSafe(canonicalRoot: string, absPath: string): Promise<void> {
  const rel = path.relative(canonicalRoot, path.dirname(absPath));
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = canonicalRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = await fs.promises.lstat(current).catch(() => null);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new HeadlessSyncBlockedError('local-path-chain-not-safe-local');
    }
    if (process.platform === 'win32' && await probeProfileFileSafetyAsync(current) !== 'safe-local') {
      throw new HeadlessSyncBlockedError('local-path-chain-not-safe-local');
    }
  }
}

/**
 * Opens `absPath` without following a final symlink where the platform supports it
 * (O_NOFOLLOW off Windows) and streams from the resulting handle only.
 *
 * Layered proof that the handle is the intended regular file beneath the validated
 * root: (a) canonical-root containment via realpath, so a parent swapped to a
 * junction/symlink pointing outside the root resolves out and is rejected; (b) every
 * parent component is an ordinary directory and passes the fsutil reparse/tag probe;
 * (c) the leaf passes the same probe and is a regular file; (d) post-open fstat must
 * match the pre-open lstat (dev/ino/size/mtime); (e) post-stream verifyUnchanged.
 *
 * Residual limitation (explicitly accepted, not silently ignored): Node exposes no
 * handle-relative / openat traversal, so a parent component swapped by a LOCAL
 * CONCURRENT MUTATOR in the micro-window between the final check and open() cannot be
 * proven absent by these primitives. Windows execute is refused entirely for this
 * reason (see the factory). POSIX execute runs under a documented threat model that
 * excludes a local attacker actively swapping ancestors during the upload; every
 * provable mismatch fails closed. Closing the window fully requires native
 * `NtCreateFile`/`OBJ_DONT_REPARSE` (Windows) or `openat`-per-component (POSIX).
 */
export async function openRegularFile(canonicalRoot: string, absPath: string): Promise<OpenedFile> {
  const resolvedRoot = await fs.promises.realpath(canonicalRoot).catch(() => null);
  const resolvedFile = await fs.promises.realpath(absPath).catch(() => null);
  if (!resolvedRoot || !resolvedFile || !isWithin(resolvedRoot, resolvedFile)) {
    throw new HeadlessSyncBlockedError('local-path-escapes-sync-root');
  }
  await assertPathChainSafe(resolvedRoot, resolvedFile);
  const before = await fs.promises.lstat(absPath);
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new HeadlessSyncBlockedError('local-file-not-regular');
  }
  if (process.platform === 'win32' && await probeProfileFileSafetyAsync(absPath) !== 'safe-local') {
    throw new HeadlessSyncBlockedError('local-file-not-safe-local');
  }
  const flags = process.platform === 'win32'
    ? fs.constants.O_RDONLY
    : fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.promises.open(absPath, flags);
  let stream: fs.ReadStream;
  let identity: { dev: number; ino: number; size: number; mtimeMs: number };
  try {
    const after = await handle.stat();
    if (!after.isFile() || after.isSymbolicLink() || !sameFileIdentity(before, after)) {
      throw new HeadlessSyncBlockedError('local-file-identity-changed');
    }
    identity = { dev: Number(after.dev), ino: Number(after.ino), size: after.size, mtimeMs: Number(after.mtimeMs) };
    // Stream from the already-opened fd: the path is never reopened here.
    stream = fs.createReadStream(absPath, { fd: handle.fd, autoClose: true, start: 0 });
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  return {
    stream,
    size: identity.size,
    async verifyUnchanged(): Promise<boolean> {
      const now = await fs.promises.lstat(absPath).catch(() => null);
      return Boolean(now && now.isFile() && !now.isSymbolicLink() && sameFileIdentity(identity, now));
    },
  };
}

/**
 * Read-only upload-safety gate. Never mutates the channel; a positive or unknown
 * auto-delete period blocks uploads so parts cannot land in an expiring channel.
 * Injected in production via {@link inspectAutoDelete}; unit tests pass a fake.
 */
export function assertChannelUploadSafe(state: { active: boolean; ttlPeriod: number | null }): void {
  if (state.ttlPeriod === null) throw new HeadlessSyncBlockedError('headless-channel-ttl-unknown');
  if (state.active) throw new HeadlessSyncBlockedError('headless-channel-ttl-active');
}

/**
 * Production factory: preflight -> connect to the already-validated channel (never
 * create/ensure) -> merge base/local/remote in memory -> isolated index -> loopback
 * DriveServer + CfApiRemoteBridge. Returns the same runtime interface the CLI drives.
 */
export async function createHeadlessUploadRuntime(opts: HeadlessUploadFactoryOptions): Promise<HeadlessSyncRuntime> {
  const log = opts.log ?? (() => {});
  // From the very entry, own the caller's key buffer and clear it on any thrown path
  // unless ownership transfers to the returned runtime (whose close() zeroes it). This
  // covers failures in the safeOpen gate, root probe, profile helper, and validation.
  const entryKey = opts.masterKey;
  let keyTransferred = false;
  try {
    return await createHeadlessUploadRuntimeImpl(opts, log, () => { keyTransferred = true; }, entryKey);
  } finally {
    if (!keyTransferred && entryKey && Buffer.isBuffer(entryKey)) entryKey.fill(0);
  }
}

async function createHeadlessUploadRuntimeImpl(
  opts: HeadlessUploadFactoryOptions,
  log: (...args: unknown[]) => void,
  onTransfer: () => void,
  entryKey: Buffer | null,
): Promise<HeadlessSyncRuntime> {
  // Execute requires a native handle-bound, no-reparse open capability. Node's own
  // path-based open (lstat + createReadStream) cannot rule out a parent-directory swap
  // between check and open on ANY platform, and Node exposes no CreateFile/openat
  // primitive. Rather than claim path-only proof is safe (or infer acceptance of a
  // local-concurrent-mutator threat model), execute fails closed until a `safeOpen`
  // capability is injected. Preview (allowUploads=false) stays available.
  if (opts.allowUploads && !opts.safeOpen) {
    throw new HeadlessSyncBlockedError(
      'headless-safe-open-capability-unavailable',
      'Headless execute requires a native handle-bound no-reparse open (Windows CreateFile(FILE_FLAG_OPEN_REPARSE_POINT)+GetFinalPathNameByHandle, or POSIX openat-per-component). Node exposes no such primitive, so execute is disabled; profile reading and preview remain available.',
    );
  }
  // Execute requires probe-validated snapshots: the by-name boundedJson fallback
  // below reads profile paths without the helper probe discipline and could trigger
  // hydration through a Cloud Files/reparse ancestor. Preview keeps the fallback.
  if (opts.allowUploads && (opts.validatedBaseIndex === undefined || opts.validatedLocalIndex === undefined)) {
    throw new HeadlessSyncBlockedError(
      'headless-validated-indexes-required',
      'Headless execute requires probe-validated base/local index snapshots; by-name profile reads are preview-only.',
    );
  }
  // Explicit-key shape is validated before any root probe: a malformed explicit
  // key is a caller/configuration error with its own typed code, and must win
  // over the sync-root safety code when both would fail. Fail-closed is kept:
  // a malformed key never proceeds, it only errors earlier and more precisely.
  // Profile-sourced keys keep their existing surface below (no explicit key
  // supplied means nothing to shape-check here).
  if (opts.masterKey && opts.masterKey.length !== cryptoMod.KEY_SIZE) {
    throw new HeadlessSyncBlockedError('headless-master-key-required', 'A valid master key (explicit or installed profile) is required for headless sync.');
  }
  const { root, identity } = await assertHeadlessSyncRoot(opts.canonicalSyncRoot, {
    lstat: (target) => fs.promises.lstat(target),
    probe: (target) => probeCloudFilesAncestorAsync(target),
  });

  // Credentials come from the injected explicit config, or — when it is absent — from
  // the already-installed profile read read-only (no bootstrap/engine/CFAPI, no writes).
  const explicit = {
    apiId: opts.apiId, apiHash: opts.apiHash, session: opts.session, channel: opts.channel, masterKey: opts.masterKey,
  };
  const hasExplicit = Boolean(explicit.apiId && explicit.apiHash && explicit.session && explicit.channel && explicit.masterKey);
  let creds = explicit;
  let profileBase: IndexJson | null = null;
  let profileIndexPath: string | null = null;
  if (!hasExplicit) {
    const profile = await readInstalledProfileReadOnly(opts.dataDir, {
      decryptProtected: opts.decryptProtected ?? (() => null),
      // Full ancestor probe (Cloud Files/reparse-safe); async is awaited inside the reader.
      probeSafety: (target) => probeCloudFilesAncestorAsync(target),
    });
    if (!profile.ok) {
      throw new HeadlessSyncBlockedError(`headless-profile-${profile.reason}`);
    }
    creds = {
      apiId: profile.apiId,
      apiHash: profile.apiHash,
      session: profile.session,
      channel: { id: profile.channel.id, hash: profile.channel.hash },
      masterKey: profile.masterKey,
    };
    profileBase = profile.baseIndex;
    profileIndexPath = path.join(opts.dataDir, brand.localIndexFileName);
  }

  if (!creds.masterKey || creds.masterKey.length !== cryptoMod.KEY_SIZE) {
    throw new HeadlessSyncBlockedError('headless-master-key-required', 'A valid master key (explicit or installed profile) is required for headless sync.');
  }
  if (!creds.apiId || !creds.apiHash || !creds.session) {
    throw new HeadlessSyncBlockedError('headless-credentials-required');
  }
  if (!creds.channel || !creds.channel.id || !creds.channel.hash) {
    throw new HeadlessSyncBlockedError('headless-channel-required');
  }

  const masterKey = creds.masterKey;
  // The key is owned here; on failure zero it, unless it is the entry key (outer finally
  // clears that) or ownership transfers to the runtime. `creds.masterKey` may be the
  // entry buffer or a freshly-read profile buffer, so guard only the fresh case.
  let keyOwnedByRuntime = false;
  const isEntryKey = creds.masterKey === entryKey;
  try {
    // Prefer helper-validated snapshots (already probe-checked) whenever supplied; only
    // fall back to a local read when the caller passed no validated copy. Never re-read a
    // helper-validated profile path here (avoids bypassing the helper's probe discipline).
    // Execute never reaches this fallback; it is preview-only (gated above).
    const baseJson = opts.validatedBaseIndex !== undefined
      ? opts.validatedBaseIndex
      : (profileBase ?? boundedJson(path.join(opts.dataDir, brand.baseIndexFileName)));
    const localJson = opts.validatedLocalIndex !== undefined
      ? opts.validatedLocalIndex
      : boundedJson(opts.indexPath);

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'televault-headless-'));
    if (await probeCloudFilesAncestorAsync(tempDir) !== 'safe-local') {
      await cleanupTemp(tempDir);
      throw new HeadlessSyncBlockedError('headless-temp-not-safe-local');
    }

    const tg = new TelegramStorage({ apiId: creds.apiId, apiHash: creds.apiHash, session: creds.session, log });
    let server: DriveServer | null = null;
    try {
      await tg.connect();
    // Reuse the previously validated channel only: `_trySavedChannel` validates via
    // GetChannels and never creates or ensures a channel.
    const ensured = await tg._trySavedChannel(creds.channel);
    if (!ensured) throw new HeadlessSyncBlockedError('headless-channel-unavailable');
    // Read-only TTL inspection: never mutates channel settings. Construction is safe
    // for preview. Execute (allowUploads) must have auto-delete provably off; an
    // active/unknown TTL fails closed so uploads cannot land in an expiring channel.
    if (opts.allowUploads) {
      assertChannelUploadSafe(await inspectAutoDelete(tg.client, tg.peer, log));
    }

    const remote = await tg.findLatestIndex(null, masterKey);
    if (remote?.locked) throw new HeadlessSyncBlockedError('headless-remote-index-locked');
    const remoteJson = remote?.data ?? null;
    const outcome = mergeIndex(baseJson, localJson, remoteJson);
    if (outcome.status === 'blocked') throw new HeadlessSyncBlockedError('merge-conflict-blocked');
    const merged = outcome.document;

    const index = new IndexStore(path.join(tempDir, 'headless-index.json'));
    index.fromJSON(merged);

    // Durable journal dir: lives under the profile, NOT tempDir, so pending
    // orphans survive close (cleanupTemp only erases session index/tmp).
    const checkpointDir = opts.checkpointDir ?? path.join(opts.dataDir, 'checkpoints');

    const token = crypto.randomBytes(16).toString('hex');
    server = new DriveServer({
      index,
      storage: tg,
      tmpDir: tempDir,
      token,
      getMasterKey: () => masterKey,
      getVaultEpoch: () => 1,
      getPartSizeMib: () => opts.partSizeMib,
      checkpointDir,
      // Retain replaced Telegram parts during PUT; finalize journals them after
      // publication is confirmed and the sweep deletes against a fresh reference.
      preserveReplacedParts: true,
      maxUploads: clampTransfers(opts.transfersSimultaneas),
      log,
    });
    await server.start(0);
    const bridge = new CfApiRemoteBridge({
      syncRootPath: root,
      baseUrl: `http://127.0.0.1:${server.port}`,
      token,
      send: async () => { throw new HeadlessSyncBlockedError('headless-cloud-to-local-blocked'); },
      log,
    });

    const runtime = createHeadlessRuntimeCore({
      syncRoot: root,
      tempDir,
      checkpointDir,
      masterKey,
      index,
      baseJson,
      localJson,
      telegram: tg,
      lstat: (target) => fs.promises.lstat(target),
      scanLocal: scanLocalFiles,
      // No path-based fallback: with safeOpen this is the native helper, and in
      // preview uploadLocal is unreachable (core start refuses without execute).
      // The typed rejection keeps any future wiring mistake fail-closed.
      openRegularFile: (absPath) => (opts.safeOpen
        ? opts.safeOpen(root, absPath)
        : Promise.reject(new HeadlessSyncBlockedError(
          'headless-safe-open-capability-unavailable',
          'Headless upload requires the native safe-open capability; Node path-based open cannot prove handle identity beneath the root.',
        ))),
      put: async (absPath, expectedIndexVersion, opened) => {
        // Hold the PUT body open until the opened-file verification passes: the gated
        // stream withholds EOF, so a mutation/identity failure aborts the PUT (and the
        // WebDAV rollback runs) before any IndexStore commit.
        const stream = gateStreamUntilVerified(opened.stream, () => opened.verifyUnchanged());
        await bridge.uploadFile(absPath, {
          expectedIndexVersion,
          openStream: async () => ({ stream, size: opened.size }),
        });
      },
      disposeResources: async () => {
        await server?.close().catch(() => {});
        await tg.disconnect().catch(() => {});
        await cleanupTemp(tempDir);
      },
      rootIdentity: identity,
      allowUploads: opts.allowUploads === true,
      log,
    });
      // Ownership transfers: runtime.close() now zeroes the key; tell the outer guard.
      keyOwnedByRuntime = true;
      onTransfer();
      return runtime;
    } catch (error) {
      await server?.close().catch(() => {});
      await tg.disconnect().catch(() => {});
      await cleanupTemp(tempDir);
      throw error;
    }
  } finally {
    // Zero the key on any failure path unless the runtime owns it. Skip when it is the
    // entry buffer: the outer guard already zeroes that on a non-transferred exit.
    if (!keyOwnedByRuntime && !isEntryKey) masterKey.fill(0);
  }
}