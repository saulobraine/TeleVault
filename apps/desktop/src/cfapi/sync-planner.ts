'use strict';

/**
 * Pure planner for a future explicit local/cloud sync job; never reads or writes files.
 * Without caller-supplied contentHash, equality uses size+mtimeMs, so content edits preserving both are undetectable.
 */
export type SyncPlanDirection = 'local-to-cloud' | 'cloud-to-local';
export type SyncPlanStatus =
  | 'upload-eligible'
  | 'download-placeholder-eligible'
  | 'hydrate-explicit-only'
  | 'unchanged'
  | 'conflict'
  | 'skipped-unknown'
  | 'vanished';

export interface SyncPlanScope {
  readonly kind: 'selected' | 'all';
  readonly paths?: readonly string[];
}

export interface SyncPlanRequest {
  readonly direction: SyncPlanDirection;
  readonly scope: SyncPlanScope;
  /** Hydration is opt-in. Only the literal boolean true authorizes it. */
  readonly hydrate?: boolean;
}

export interface SyncFingerprintInput {
  readonly size?: number | null;
  readonly mtimeMs?: number | null;
  /** Optional trusted content digest supplied by the caller; never computed here. */
  readonly contentHash?: string | null;
}

export interface SyncSnapshotEntry extends SyncFingerprintInput {
  readonly path: string;
  readonly type: 'file' | 'dir';
  readonly exists?: boolean;
  readonly fileId?: string | null;
  /** Opaque version token for the corresponding IndexNode, when available. */
  readonly remoteVersion?: string | null;
  /** Optional last-common fingerprints when local and remote mtimes differ by design. */
  readonly localBase?: SyncFingerprintInput;
  readonly remoteBase?: SyncFingerprintInput;
  /** False means required source metadata (for example Telegram parts) is incomplete. */
  readonly metadataKnown?: boolean;
}

export interface SyncMetadataProbe {
  readonly path: string;
  readonly exists?: boolean;
  readonly isPlaceholder?: boolean;
  readonly hydrated?: boolean;
  readonly inSync?: boolean;
  /** True only when every parent is a known directory or the SyncRoot itself. */
  readonly parentChainKnown?: boolean;
}

export interface SyncPlannerSnapshot {
  readonly syncRootPath: string;
  readonly indexRevision: number;
  readonly remoteEntries: readonly SyncSnapshotEntry[];
  readonly localEntries: readonly SyncSnapshotEntry[];
  /** Current in-process IndexStore versions, distinct from the remote Telegram snapshot. */
  readonly localIndexEntries?: readonly SyncSnapshotEntry[];
  /** Last common version, when available, for three-way conflict decisions. */
  readonly baseEntries?: readonly SyncSnapshotEntry[];
  /** Missing, null, or incomplete probes are unknown and fail closed. */
  readonly probes: readonly (SyncMetadataProbe | null)[];
  /** True only if the sidecar atomically refuses to replace an ordinary file during placeholder creation. */
  readonly placeholderCreateAtomic?: boolean;
}

export interface SyncPlanItemSnapshot {
  readonly remoteFingerprint: string | null;
  readonly remoteVersion: string | null;
  readonly localIndexVersion: string | null;
  readonly localFingerprint: string | null;
  readonly baseFingerprint: string | null;
  readonly probe: string;
}

export interface SyncPlanItem {
  /** Canonical SyncRoot-relative path, slash separated and without a leading slash. */
  readonly path: string;
  readonly type: 'file' | 'dir' | 'unknown';
  readonly status: SyncPlanStatus;
  readonly reason: string;
  readonly size: number | null;
  readonly snapshot: SyncPlanItemSnapshot;
}

export interface SyncPlanScopeMember {
  readonly identity: string;
  readonly path: string;
}

export interface SyncPlan {
  readonly version: 1;
  readonly direction: SyncPlanDirection;
  readonly scope: { readonly kind: 'selected' | 'all'; readonly paths?: readonly string[] };
  readonly hydrate: boolean;
  readonly syncRootPath: string;
  readonly indexRevision: number;
  readonly placeholderCreateAtomic: boolean;
  /** Canonical membership of remote/local paths included by the scope at preview time. */
  readonly scopeFingerprint: string;
  readonly scopeMembers: readonly SyncPlanScopeMember[];
  readonly items: readonly SyncPlanItem[];
}

export interface SyncPlanRevalidation {
  readonly valid: boolean;
  readonly reason?: 'index-revision-changed' | 'snapshot-changed' | 'invalid-current-snapshot';
  readonly stalePaths: readonly string[];
}

export class SyncPlanInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncPlanInputError';
  }
}

interface NormalizedSnapshot {
  readonly root: string;
  readonly remote: Map<string, SyncSnapshotEntry>;
  readonly local: Map<string, SyncSnapshotEntry>;
  readonly localIndex: Map<string, SyncSnapshotEntry>;
  readonly base: Map<string, SyncSnapshotEntry>;
  readonly probes: Map<string, SyncMetadataProbe | null>;
}

function assertWin32SafeSegment(segment: string): void {
  if (segment.endsWith('.') || segment.endsWith(' ')) {
    throw new SyncPlanInputError('Segmento com ponto ou espaço final cria alias Win32.');
  }
  const basename = (segment.split('.', 1)[0] || '').replace(/[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(basename)) {
    throw new SyncPlanInputError('Nome de dispositivo Win32 reservado.');
  }
}

function normalizeRoot(rawRoot: string): string {
  if (typeof rawRoot !== 'string' || rawRoot.includes('\0')) throw new SyncPlanInputError('SyncRoot inválido.');
  const value = rawRoot.replace(/\//g, '\\').replace(/\\+$/, '');
  if (value.startsWith('\\\\') || !/^[a-zA-Z]:\\/.test(value)) {
    throw new SyncPlanInputError('SyncRoot deve ser um caminho absoluto local, não UNC.');
  }
  const drive = value.slice(0, 2).toLowerCase();
  const segments = value.slice(3).split('\\');
  if (!segments.length || segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
    throw new SyncPlanInputError('SyncRoot contém segmento inválido.');
  }
  for (const segment of segments) assertWin32SafeSegment(segment);
  return `${drive}\\${segments.join('\\')}`;
}

function normalizePath(rawPath: unknown, root: string): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) throw new SyncPlanInputError('Caminho de sync inválido.');
  if (!rawPath) throw new SyncPlanInputError('Caminho de sync vazio.');
  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) throw new SyncPlanInputError('Caminho UNC não permitido.');
  if (rawPath.startsWith('\\')) throw new SyncPlanInputError('Caminho enraizado fora do SyncRoot.');
  let value = rawPath.replace(/\//g, '\\');

  if (/^[a-zA-Z]:/.test(value)) {
    if (!/^[a-zA-Z]:\\/.test(value)) throw new SyncPlanInputError('Caminho absoluto incompleto.');
    value = value.replace(/\\+$/, '');
    const lowerRoot = root.toLowerCase();
    const lowerValue = value.toLowerCase();
    if (lowerValue === lowerRoot) return '';
    if (!lowerValue.startsWith(`${lowerRoot}\\`)) throw new SyncPlanInputError('Caminho fora do SyncRoot.');
    value = value.slice(root.length + 1);
  } else {
    // IndexStore paths use one forward slash; treat it as SyncRoot-relative.
    if (value.startsWith('\\')) {
      if (value.startsWith('\\\\')) throw new SyncPlanInputError('Caminho UNC não permitido.');
      value = value.slice(1);
    }
    value = value.replace(/\\+$/, '');
  }

  if (value.includes(':')) throw new SyncPlanInputError('Caminho com prefixo de unidade não permitido.');
  if (!value) return '';
  const segments = value.split('\\');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new SyncPlanInputError('Caminho contém segmento inválido.');
  }
  for (const segment of segments) assertWin32SafeSegment(segment);
  return segments.join('/');
}

function pathKey(relPath: string): string {
  return relPath.toLowerCase();
}

function fingerprint(entry: SyncFingerprintInput | undefined): string | null {
  if (!entry) return null;
  if (typeof entry.contentHash === 'string' && entry.contentHash.trim()) {
    return `hash:${entry.contentHash.trim().toLowerCase()}`;
  }
  if (typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0
    && typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs) && entry.mtimeMs >= 0) {
    return `size-mtime:${entry.size}:${entry.mtimeMs}`;
  }
  return null;
}

function snapshotFingerprint(entry: SyncSnapshotEntry | undefined): string | null {
  if (!entry) return null;
  return `${fingerprint(entry) ?? 'unknown'}|type:${entry.type}|exists:${entry.exists === true ? '1' : entry.exists === false ? '0' : '?'}|fileId:${entry.fileId || ''}|remoteVersion:${entry.remoteVersion || ''}|metadata:${entry.metadataKnown === false ? '0' : entry.metadataKnown === true ? '1' : '?'}|localBase:${fingerprint(entry.localBase) || ''}|remoteBase:${fingerprint(entry.remoteBase) || ''}`;
}

function probeToken(probe: SyncMetadataProbe | null | undefined): string {
  if (!probe) return 'unknown';
  const tri = (value: boolean | undefined): string => value === true ? '1' : value === false ? '0' : '?';
  return `exists=${tri(probe.exists)};placeholder=${tri(probe.isPlaceholder)};hydrated=${tri(probe.hydrated)};inSync=${tri(probe.inSync)};parents=${tri(probe.parentChainKnown)}`;
}

function addEntries(
  root: string,
  entries: readonly SyncSnapshotEntry[],
  label: string,
): Map<string, SyncSnapshotEntry> {
  const result = new Map<string, SyncSnapshotEntry>();
  for (const entry of entries) {
    const rel = normalizePath(entry.path, root);
    if (!rel) continue;
    const key = pathKey(rel);
    if (result.has(key)) throw new SyncPlanInputError(`Snapshot ${label} contém caminho duplicado após normalização.`);
    result.set(key, { ...entry, path: rel });
  }
  return result;
}

function normalizeSnapshot(snapshot: SyncPlannerSnapshot): NormalizedSnapshot {
  if (!Number.isSafeInteger(snapshot.indexRevision) || snapshot.indexRevision < 0) {
    throw new SyncPlanInputError('Revisão do índice inválida.');
  }
  const root = normalizeRoot(snapshot.syncRootPath);
  const remote = addEntries(root, snapshot.remoteEntries, 'remoto');
  const local = addEntries(root, snapshot.localEntries, 'local');
  const localIndex = addEntries(root, snapshot.localIndexEntries || [], 'índice local');
  const base = addEntries(root, snapshot.baseEntries || [], 'base');
  const probes = new Map<string, SyncMetadataProbe | null>();
  for (const probe of snapshot.probes) {
    if (!probe) continue;
    const rel = normalizePath(probe.path, root);
    if (!rel) continue;
    const key = pathKey(rel);
    if (probes.has(key)) throw new SyncPlanInputError('Snapshot de probes contém caminho duplicado após normalização.');
    probes.set(key, { ...probe, path: rel });
  }
  return { root, remote, local, localIndex, base, probes };
}

interface ScopeIndex {
  readonly all: boolean;
  readonly exactKeys: ReadonlySet<string>;
  readonly dirPrefixes: readonly string[];
}

function buildScopeIndex(
  scope: { readonly kind: 'selected' | 'all'; readonly paths?: readonly string[] },
  snapshot: NormalizedSnapshot,
): ScopeIndex {
  if (scope.kind === 'all') return { all: true, exactKeys: new Set(), dirPrefixes: [] };
  const exactKeys = new Set<string>();
  const dirPrefixes: string[] = [];
  for (const selected of scope.paths || []) {
    if (!selected) return { all: true, exactKeys, dirPrefixes };
    const selectedKey = pathKey(selected);
    exactKeys.add(selectedKey);
    const selectedNode = snapshot.remote.get(selectedKey) ?? snapshot.local.get(selectedKey);
    if (selectedNode?.type !== 'file') dirPrefixes.push(selected.toLowerCase());
  }
  return { all: false, exactKeys, dirPrefixes };
}

function pathInScopeIndex(index: ScopeIndex, candidateKey: string): boolean {
  if (index.all) return true;
  if (index.exactKeys.has(candidateKey)) return true;
  for (const prefix of index.dirPrefixes) {
    if (candidateKey.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function collectScopeMembers(
  snapshot: NormalizedSnapshot,
  scope: { readonly kind: 'selected' | 'all'; readonly paths?: readonly string[] },
): SyncPlanScopeMember[] {
  const index = buildScopeIndex(scope, snapshot);
  const members: SyncPlanScopeMember[] = [];
  for (const [source, entries] of [['remote', snapshot.remote], ['local', snapshot.local]] as const) {
    for (const entry of entries.values()) {
      if (!pathInScopeIndex(index, pathKey(entry.path))) continue;
      members.push({
        identity: `${source}:${pathKey(entry.path)}:${entry.type}`,
        path: entry.path,
      });
    }
  }
  return members.sort((a, b) => a.identity.localeCompare(b.identity, 'en'));
}

function scopeFingerprint(members: readonly SyncPlanScopeMember[]): string {
  return JSON.stringify(members.map((member) => member.identity));
}

function changedScopePaths(
  planned: readonly SyncPlanScopeMember[],
  current: readonly SyncPlanScopeMember[],
): string[] {
  const plannedByIdentity = new Map(planned.map((member) => [member.identity, member.path]));
  const currentByIdentity = new Map(current.map((member) => [member.identity, member.path]));
  const changed = new Set<string>();
  for (const [identity, memberPath] of plannedByIdentity) {
    if (!currentByIdentity.has(identity)) changed.add(memberPath);
  }
  for (const [identity, memberPath] of currentByIdentity) {
    if (!plannedByIdentity.has(identity)) changed.add(memberPath);
  }
  return [...changed].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'en'));
}

function probeFor(snapshot: NormalizedSnapshot, key: string): SyncMetadataProbe | null {
  return snapshot.probes.get(key) ?? null;
}

function classify(
  direction: SyncPlanDirection,
  hydrate: boolean,
  placeholderCreateAtomic: boolean,
  remote: SyncSnapshotEntry | undefined,
  local: SyncSnapshotEntry | undefined,
  base: SyncSnapshotEntry | undefined,
  probe: SyncMetadataProbe | null,
  localIndex: SyncSnapshotEntry | undefined,
): { status: SyncPlanStatus; reason: string } {
  if (remote?.exists === false) {
    return { status: 'vanished', reason: 'remote-entry-missing-at-snapshot' };
  }
  if (local?.exists === false) {
    return { status: 'vanished', reason: 'local-path-missing-at-snapshot' };
  }
  const presentEntries = [remote, local, base].filter((entry): entry is SyncSnapshotEntry => Boolean(entry && entry.exists !== false));
  if (presentEntries.some((entry) => entry.type !== presentEntries[0]?.type)) {
    return { status: 'conflict', reason: 'file-directory-type-mismatch' };
  }
  const type = remote?.type ?? local?.type ?? base?.type ?? 'file';
  if (type === 'dir') return { status: 'unchanged', reason: 'directory-container' };
  if (!probe || typeof probe.isPlaceholder !== 'boolean') {
    return { status: 'skipped-unknown', reason: 'placeholder-metadata-unknown' };
  }
  if (probe.exists === false) {
    // A complete local snapshot with no row plus a conclusive sidecar absence is
    // the one supported metadata-only placeholder creation case. If a local row
    // existed, this is a vanished-after-scan race and must never mutate.
    if (direction === 'cloud-to-local' && !local && probe.isPlaceholder === false) {
      if (!placeholderCreateAtomic) return { status: 'skipped-unknown', reason: 'atomic-placeholder-create-unavailable' };
      if (probe.parentChainKnown !== true) return { status: 'skipped-unknown', reason: 'parent-directory-metadata-unknown' };
      if (!remote || remote.type !== 'file' || remote.metadataKnown !== true || !fingerprint(remote)) {
        return { status: 'skipped-unknown', reason: 'remote-content-metadata-incomplete' };
      }
      return { status: 'download-placeholder-eligible', reason: 'remote-only-file-needs-metadata-placeholder' };
    }
    // Local delete vs remote edit since base is a conflict, not a silent vanish:
    // the remote side moved after the common base, so dropping the item would
    // lose the divergence. Unchanged remote keeps the vanished classification.
    if (direction === 'local-to-cloud' && !local && base && base.exists !== false && remote && remote.metadataKnown !== false) {
      const remoteBaseFingerprint = fingerprint(base.remoteBase) ?? fingerprint(base);
      const remoteFingerprint = fingerprint(remote);
      if (remoteFingerprint && remoteBaseFingerprint && remoteFingerprint !== remoteBaseFingerprint) {
        return { status: 'conflict', reason: 'remote-changed-local-deleted' };
      }
    }
    return { status: 'vanished', reason: 'local-path-missing-at-snapshot-or-probe' };
  }
  if (probe.exists !== true) return { status: 'skipped-unknown', reason: 'placeholder-existence-unknown' };
  if (remote?.metadataKnown === false) {
    return { status: 'skipped-unknown', reason: 'remote-content-metadata-incomplete' };
  }

  const localFp = fingerprint(local);
  const remoteFp = fingerprint(remote);
  const baseFp = base?.exists === false ? null : fingerprint(base);
  const localBaseFp = base?.exists === false ? null : fingerprint(base?.localBase) ?? baseFp;
  const remoteBaseFp = base?.exists === false ? null : fingerprint(base?.remoteBase) ?? baseFp;

  if (direction === 'local-to-cloud') {
    if (!local || local.exists !== true) return { status: 'skipped-unknown', reason: 'local-snapshot-missing' };
    if (probe.isPlaceholder !== false) return { status: 'skipped-unknown', reason: 'local-source-is-not-confirmed-ordinary-file' };
    if (!localFp) return { status: 'skipped-unknown', reason: 'local-fingerprint-incomplete' };
    if (!remote) {
      const localIndexGuardsPass =
        localIndex !== undefined &&
        localIndex.type === local.type &&
        localIndex.exists !== false &&
        localIndex.metadataKnown !== false;
      const localIndexFp = localIndexGuardsPass ? fingerprint(localIndex) : null;
      if (localIndexFp && localIndexFp === localFp) {
        return { status: 'unchanged', reason: 'local-index-matches-disk-remote-unpublished' };
      }
      // A real common base changes the meaning of absence: the remote entry was
      // deleted or renamed since base. Local edits then conflict instead of
      // silently resurrecting the old path; unchanged local stays unchanged.
      if (!base || base.exists === false) return { status: 'upload-eligible', reason: 'remote-entry-absent' };
      if (!localBaseFp || !remoteBaseFp) return { status: 'conflict', reason: 'different-sides-without-common-base' };
      if (localFp === localBaseFp) return { status: 'unchanged', reason: 'remote-entry-deleted-local-unchanged' };
      return { status: 'conflict', reason: 'remote-deleted-local-changed' };
    }
    if (!remoteFp) return { status: 'skipped-unknown', reason: 'remote-fingerprint-incomplete' };
    if (localFp === remoteFp) return { status: 'unchanged', reason: 'local-and-remote-fingerprint-match' };
    if (!localBaseFp || !remoteBaseFp) return { status: 'conflict', reason: 'different-sides-without-common-base' };
    const localChanged = localFp !== localBaseFp;
    const remoteChanged = remoteFp !== remoteBaseFp;
    if (localChanged && remoteChanged) return { status: 'conflict', reason: 'both-sides-changed-from-base' };
    if (localChanged) return { status: 'upload-eligible', reason: 'local-changed-remote-still-at-base' };
    if (remoteChanged) return { status: 'unchanged', reason: 'remote-only-change-not-uploaded-in-this-direction' };
    // Neither side moved from its own recorded base: the fingerprint
    // divergence is the known base divergence (e.g. legacy nodes carrying
    // commit-time mtime instead of source mtime), not a new conflict.
    return { status: 'unchanged', reason: 'both-sides-at-recorded-bases' };
  }

  if (!remote) return { status: 'skipped-unknown', reason: 'remote-index-entry-absent' };
  if (!local || local.exists !== true) return { status: 'skipped-unknown', reason: 'local-snapshot-missing' };
  if (!remoteFp) return { status: 'skipped-unknown', reason: 'remote-fingerprint-incomplete' };
  if (probe.isPlaceholder === false) {
    if (!localFp) return { status: 'skipped-unknown', reason: 'local-fingerprint-incomplete' };
    return localFp === remoteFp
      ? { status: 'unchanged', reason: 'ordinary-local-content-matches-remote' }
      : { status: 'conflict', reason: 'refuse-to-overwrite-ordinary-local-file' };
  }
  if (probe.hydrated === true) {
    if (!localFp) return { status: 'skipped-unknown', reason: 'local-fingerprint-incomplete' };
    return localFp === remoteFp
      ? { status: 'unchanged', reason: 'hydrated-placeholder-matches-remote' }
      : { status: 'conflict', reason: 'hydrated-placeholder-differs-from-remote' };
  }
  if (probe.hydrated !== false) return { status: 'skipped-unknown', reason: 'placeholder-hydration-state-unknown' };
  return hydrate
    ? { status: 'download-placeholder-eligible', reason: 'explicit-hydration-requested' }
    : { status: 'hydrate-explicit-only', reason: 'hydration-requires-explicit-true' };
}

/** Creates a deterministic, filesystem-free plan from caller-provided snapshots. */
export function createSyncPlan(snapshot: SyncPlannerSnapshot, request: SyncPlanRequest): SyncPlan {
  if (request.direction !== 'local-to-cloud' && request.direction !== 'cloud-to-local') {
    throw new SyncPlanInputError('Direção de sync inválida.');
  }
  if (!request.scope || (request.scope.kind !== 'all' && request.scope.kind !== 'selected')) {
    throw new SyncPlanInputError('Escopo de sync inválido.');
  }
  if (request.scope.kind === 'selected' && (!Array.isArray(request.scope.paths) || request.scope.paths.length === 0)) {
    throw new SyncPlanInputError('O escopo selected requer ao menos um caminho.');
  }

  const normalized = normalizeSnapshot(snapshot);
  const requestedPaths = request.scope.kind === 'selected'
    ? [...new Map(request.scope.paths!.map((rawPath) => {
      const relPath = normalizePath(rawPath, normalized.root);
      return [pathKey(relPath), relPath] as const;
    })).values()]
    : [];
  const canonicalScope = request.scope.kind === 'all'
    ? { kind: 'all' as const }
    : { kind: 'selected' as const, paths: requestedPaths };
  const paths = new Map<string, string>();
  if (request.scope.kind === 'selected') {
    for (const selected of requestedPaths) paths.set(pathKey(selected), selected);
  }
  const scopeIndex = buildScopeIndex(canonicalScope, normalized);
  for (const source of [normalized.remote, normalized.local]) {
    for (const [key, entry] of source) {
      if (pathInScopeIndex(scopeIndex, key)) paths.set(key, entry.path);
    }
  }
  const scopeMembers = collectScopeMembers(normalized, canonicalScope);
  const placeholderCreateAtomic = snapshot.placeholderCreateAtomic === true;

  const items: SyncPlanItem[] = [...paths.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'en'))
    .map(([key, relPath]) => {
      const remote = normalized.remote.get(key);
      const local = normalized.local.get(key);
      const localIndexEntry = normalized.localIndex.get(key);
      const base = normalized.base.get(key);
      const probe = probeFor(normalized, key);
      const outcome = classify(request.direction, request.hydrate === true, placeholderCreateAtomic, remote, local, base, probe, localIndexEntry);
      const type = remote?.type ?? local?.type ?? 'unknown';
      const size = remote?.size ?? local?.size ?? null;
      return {
        path: relPath,
        type,
        status: outcome.status,
        reason: outcome.reason,
        size: typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null,
        snapshot: {
          remoteFingerprint: snapshotFingerprint(remote),
          remoteVersion: remote?.remoteVersion ?? (remote ? snapshotFingerprint(remote) : null),
          localIndexVersion: localIndexEntry?.remoteVersion ?? (localIndexEntry ? snapshotFingerprint(localIndexEntry) : null),
          localFingerprint: snapshotFingerprint(local),
          baseFingerprint: snapshotFingerprint(base),
          probe: probeToken(probe),
        },
      };
    });

  return {
    version: 1,
    direction: request.direction,
    scope: request.scope.kind === 'all'
      ? { kind: 'all' }
      : { kind: 'selected', paths: requestedPaths },
    hydrate: request.hydrate === true,
    syncRootPath: normalized.root,
    indexRevision: snapshot.indexRevision,
    placeholderCreateAtomic,
    scopeFingerprint: scopeFingerprint(scopeMembers),
    scopeMembers,
    items,
  };
}

/** Returns stale paths before execution; it never attempts the planned operation. */
export function revalidateSyncPlan(plan: SyncPlan, current: SyncPlannerSnapshot): SyncPlanRevalidation {
  let normalized: NormalizedSnapshot;
  try {
    normalized = normalizeSnapshot(current);
  } catch {
    return { valid: false, reason: 'invalid-current-snapshot', stalePaths: [] };
  }
  if (normalized.root.toLowerCase() !== plan.syncRootPath.toLowerCase()) {
    return { valid: false, reason: 'invalid-current-snapshot', stalePaths: [] };
  }
  if (current.indexRevision !== plan.indexRevision) {
    return { valid: false, reason: 'index-revision-changed', stalePaths: [] };
  }
  const currentScopeMembers = collectScopeMembers(normalized, plan.scope);
  const currentScopeFingerprint = scopeFingerprint(currentScopeMembers);
  const stalePaths = new Set(changedScopePaths(plan.scopeMembers, currentScopeMembers));
  if ((current.placeholderCreateAtomic === true) !== plan.placeholderCreateAtomic) {
    for (const item of plan.items) {
      if (item.status === 'download-placeholder-eligible') stalePaths.add(item.path);
    }
  }
  for (const item of plan.items) {
    const key = pathKey(item.path);
    const currentRemote = normalized.remote.get(key);
    const currentLocalIndex = normalized.localIndex.get(key);
    const currentState: SyncPlanItemSnapshot = {
      remoteFingerprint: snapshotFingerprint(currentRemote),
      remoteVersion: currentRemote?.remoteVersion ?? (currentRemote ? snapshotFingerprint(currentRemote) : null),
      localIndexVersion: currentLocalIndex?.remoteVersion ?? (currentLocalIndex ? snapshotFingerprint(currentLocalIndex) : null),
      localFingerprint: snapshotFingerprint(normalized.local.get(key)),
      baseFingerprint: snapshotFingerprint(normalized.base.get(key)),
      probe: probeToken(probeFor(normalized, key)),
    };
    if (currentState.remoteFingerprint !== item.snapshot.remoteFingerprint
      || currentState.remoteVersion !== item.snapshot.remoteVersion
      || currentState.localIndexVersion !== item.snapshot.localIndexVersion
      || currentState.localFingerprint !== item.snapshot.localFingerprint
      || currentState.baseFingerprint !== item.snapshot.baseFingerprint
      || currentState.probe !== item.snapshot.probe) stalePaths.add(item.path);
  }
  if (currentScopeFingerprint !== plan.scopeFingerprint && stalePaths.size === 0) {
    stalePaths.add(plan.scope.kind === 'selected' ? (plan.scope.paths?.[0] || '') : '');
  }
  const sortedStalePaths = [...stalePaths].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase(), 'en'));
  return sortedStalePaths.length
    ? { valid: false, reason: 'snapshot-changed', stalePaths: sortedStalePaths }
    : { valid: true, stalePaths: [] };
}
