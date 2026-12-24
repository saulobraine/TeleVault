'use strict';
// Hierarchical 3-way merge of decrypted index meta (vault, pastas, sync).
// Pure and deterministic: no IO, no shared state, inputs are never mutated.
//
// Policy:
// - Monotonic routing state mirrors production `sync.ts` and converges:
//   `sync.chats` and `pastas` pick the newest entry by `at` (canonical JSON
//   breaks ties) and keep the maximum `lastId` seen on any side.
// - Everything else (the vault trust root, scalar sync fields, unknown keys)
//   is a strict 3-way value merge. A field changed divergently on both sides
//   fails closed: it is omitted from the merged meta and reported as a
//   blocked MetaConflict. Callers must not publish while conflicts exist.

import { keyOf } from './paths';
import type { FolderChannelEntry, IndexMeta, SyncChatEntry } from './types';

export type MetaConflictType = 'create-create' | 'modify-modify' | 'delete-modify';

export interface MetaConflict {
  path: string;
  type: MetaConflictType;
  localPresent: boolean;
  remotePresent: boolean;
  resolution: 'blocked';
}

export interface MergeMetaResult {
  meta: IndexMeta;
  conflicts: MetaConflict[];
}

type ThreeWayOutcome =
  | { kind: 'value'; value: unknown }
  | { kind: 'blocked'; type: MetaConflictType };

const ABSENT_CANONICAL = '"__televault_absent__"';

/** Canonical JSON: sorted object keys, so equality ignores insertion order. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return ABSENT_CANONICAL;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? ABSENT_CANONICAL;
  if (Array.isArray(value)) return canonicalArrayJson(value);
  return canonicalObjectJson(value as Record<string, unknown>);
}

function canonicalArrayJson(value: unknown[]): string {
  return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
}

function canonicalObjectJson(value: Record<string, unknown>): string {
  const parts = Object.keys(value)
    .sort()
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${parts.join(',')}}`;
}

/** Order-insensitive deep equality for JSON-decrypted documents. */
export function metaEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left ?? {}) === canonicalJson(right ?? {});
}

function valuesEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/** Deep clone normalized to canonical key order; `undefined` stays absent. */
function cloneValue<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(canonicalJson(value)) as T;
}

function blockedType(baseValue: unknown, localValue: unknown, remoteValue: unknown): MetaConflictType {
  if (valuesEqual(localValue, undefined) || valuesEqual(remoteValue, undefined)) return 'delete-modify';
  if (valuesEqual(baseValue, undefined)) return 'create-create';
  return 'modify-modify';
}

/** Strict 3-way value merge: pick the side that moved, block true divergence. */
function threeWayValue(baseValue: unknown, localValue: unknown, remoteValue: unknown): ThreeWayOutcome {
  if (valuesEqual(localValue, remoteValue)) return { kind: 'value', value: cloneValue(localValue) };
  if (valuesEqual(localValue, baseValue)) return { kind: 'value', value: cloneValue(remoteValue) };
  if (valuesEqual(remoteValue, baseValue)) return { kind: 'value', value: cloneValue(localValue) };
  return { kind: 'blocked', type: blockedType(baseValue, localValue, remoteValue) };
}

function pushMetaConflict(
  conflicts: MetaConflict[],
  path: string,
  type: MetaConflictType,
  localValue: unknown,
  remoteValue: unknown,
): void {
  conflicts.push({
    path,
    type,
    localPresent: localValue !== undefined && localValue !== null,
    remotePresent: remoteValue !== undefined && remoteValue !== null,
    resolution: 'blocked',
  });
}

interface TimedEntry {
  at?: number;
}

/** Newest entry wins; equal `at` falls back to the larger canonical JSON. */
function pickNewestEntry<T extends TimedEntry>(entries: readonly T[]): T {
  let winner = entries[0];
  for (const entry of entries.slice(1)) {
    if (isNewerEntry(entry, winner)) winner = entry;
  }
  return winner;
}

function isNewerEntry<T extends TimedEntry>(candidate: T, incumbent: T): boolean {
  const candidateAt = candidate.at || 0;
  const incumbentAt = incumbent.at || 0;
  if (candidateAt !== incumbentAt) return candidateAt > incumbentAt;
  return canonicalJson(candidate) > canonicalJson(incumbent);
}

function maxLastId(entries: ReadonlyArray<TimedEntry & { lastId?: number } | undefined>): number {
  let maximum = 0;
  for (const entry of entries) maximum = Math.max(maximum, entry?.lastId || 0);
  return maximum;
}

function presentEntries<T>(entries: ReadonlyArray<T | undefined>): T[] {
  return entries.filter((entry): entry is T => entry !== undefined);
}

/** Convergent chat entry: strict pick when not divergent, else newest + max lastId. */
function mergeChatEntry(
  baseEntry: SyncChatEntry | undefined,
  localEntry: SyncChatEntry | undefined,
  remoteEntry: SyncChatEntry | undefined,
): SyncChatEntry | undefined {
  if (localEntry === undefined && remoteEntry === undefined) return undefined;
  const outcome = threeWayValue(baseEntry, localEntry, remoteEntry);
  if (outcome.kind === 'blocked') return convergeChatEntry(baseEntry, localEntry, remoteEntry);
  if (outcome.value === undefined) return undefined;
  return withMonotonicLastId(outcome.value as SyncChatEntry, [baseEntry, localEntry, remoteEntry]);
}

function convergeChatEntry(
  baseEntry: SyncChatEntry | undefined,
  localEntry: SyncChatEntry | undefined,
  remoteEntry: SyncChatEntry | undefined,
): SyncChatEntry {
  const sides = presentEntries([localEntry, remoteEntry]);
  const winner = pickNewestEntry(sides);
  return withMonotonicLastId(cloneValue(winner), [baseEntry, localEntry, remoteEntry]);
}

function withMonotonicLastId(
  entry: SyncChatEntry,
  sides: ReadonlyArray<SyncChatEntry | undefined>,
): SyncChatEntry {
  return { ...entry, lastId: maxLastId([entry, ...sides]) };
}

function mergeChats(
  baseChats: Record<string, SyncChatEntry> | undefined,
  localChats: Record<string, SyncChatEntry> | undefined,
  remoteChats: Record<string, SyncChatEntry> | undefined,
): Record<string, SyncChatEntry> {
  const mergedChats: Record<string, SyncChatEntry> = {};
  const keys = new Set([...Object.keys(localChats || {}), ...Object.keys(remoteChats || {})]);
  for (const key of [...keys].sort()) {
    const mergedEntry = mergeChatEntry(baseChats?.[key], localChats?.[key], remoteChats?.[key]);
    if (mergedEntry) mergedChats[key] = mergedEntry;
  }
  return mergedChats;
}

function channelIdOf(entry: FolderChannelEntry | undefined): string | null {
  if (!entry?.ref || entry.ref.id === undefined || entry.ref.id === null) return null;
  return String(entry.ref.id);
}

function collectChannelEntries(
  pastas: Record<string, FolderChannelEntry> | undefined,
  byChannelId: Map<string, FolderChannelEntry[]>,
): void {
  for (const entry of Object.values(pastas || {})) {
    const channelId = channelIdOf(entry);
    if (channelId === null) continue;
    const entries = byChannelId.get(channelId) || [];
    entries.push(entry);
    byChannelId.set(channelId, entries);
  }
}

function mergePastasEntry(entries: FolderChannelEntry[]): FolderChannelEntry {
  const winner = cloneValue(pickNewestEntry(entries));
  return { ...winner, lastId: maxLastId(entries) };
}

/** Folder channels converge by channel id; a channel absent from both sides is deleted. */
function mergePastas(
  basePastas: Record<string, FolderChannelEntry> | undefined,
  localPastas: Record<string, FolderChannelEntry> | undefined,
  remotePastas: Record<string, FolderChannelEntry> | undefined,
): Record<string, FolderChannelEntry> {
  const byChannelId = new Map<string, FolderChannelEntry[]>();
  collectChannelEntries(basePastas, byChannelId);
  collectChannelEntries(localPastas, byChannelId);
  collectChannelEntries(remotePastas, byChannelId);
  const activeChannelIds = new Set<string>();
  for (const side of [localPastas, remotePastas]) collectActiveChannelIds(side, activeChannelIds);
  const mergedPastas: Record<string, FolderChannelEntry> = {};
  for (const channelId of [...activeChannelIds].sort()) {
    const entries = byChannelId.get(channelId);
    if (!entries?.length) continue;
    const mergedEntry = mergePastasEntry(entries);
    mergedPastas[keyOf(mergedEntry.path)] = mergedEntry;
  }
  return mergedPastas;
}

function collectActiveChannelIds(
  pastas: Record<string, FolderChannelEntry> | undefined,
  activeChannelIds: Set<string>,
): void {
  for (const entry of Object.values(pastas || {})) {
    const channelId = channelIdOf(entry);
    if (channelId !== null) activeChannelIds.add(channelId);
  }
}

function recordOf(meta: IndexMeta | null | undefined): Record<string, unknown> {
  return (meta || {}) as Record<string, unknown>;
}

function mergeVaultField(
  mergedMeta: IndexMeta,
  conflicts: MetaConflict[],
  baseMeta: Record<string, unknown>,
  localMeta: Record<string, unknown>,
  remoteMeta: Record<string, unknown>,
): void {
  const outcome = threeWayValue(baseMeta.vault ?? undefined, localMeta.vault ?? undefined, remoteMeta.vault ?? undefined);
  if (outcome.kind === 'blocked') {
    pushMetaConflict(conflicts, '/meta/vault', outcome.type, localMeta.vault, remoteMeta.vault);
    return;
  }
  if (outcome.value !== undefined) mergedMeta.vault = outcome.value as IndexMeta['vault'];
}

function mergeUnknownFields(
  target: Record<string, unknown>,
  conflicts: MetaConflict[],
  pathPrefix: string,
  excludedKeys: ReadonlySet<string>,
  baseRecord: Record<string, unknown>,
  localRecord: Record<string, unknown>,
  remoteRecord: Record<string, unknown>,
): void {
  const keys = new Set([...Object.keys(localRecord), ...Object.keys(remoteRecord)]);
  for (const key of [...keys].sort()) {
    if (excludedKeys.has(key)) continue;
    mergeUnknownField(target, conflicts, pathPrefix, key, baseRecord, localRecord, remoteRecord);
  }
}

function mergeUnknownField(
  target: Record<string, unknown>,
  conflicts: MetaConflict[],
  pathPrefix: string,
  key: string,
  baseRecord: Record<string, unknown>,
  localRecord: Record<string, unknown>,
  remoteRecord: Record<string, unknown>,
): void {
  const outcome = threeWayValue(baseRecord[key], localRecord[key], remoteRecord[key]);
  if (outcome.kind === 'blocked') {
    pushMetaConflict(conflicts, `${pathPrefix}/${key}`, outcome.type, localRecord[key], remoteRecord[key]);
    return;
  }
  if (outcome.value !== undefined) target[key] = outcome.value;
}

const SYNC_RESERVED_KEYS: ReadonlySet<string> = new Set(['chats']);
const META_RESERVED_KEYS: ReadonlySet<string> = new Set(['vault', 'pastas', 'sync']);

function mergeSyncField(
  mergedMeta: IndexMeta,
  conflicts: MetaConflict[],
  baseMeta: IndexMeta | null | undefined,
  localMeta: IndexMeta | null | undefined,
  remoteMeta: IndexMeta | null | undefined,
): void {
  if (!baseMeta?.sync && !localMeta?.sync && !remoteMeta?.sync) return;
  const mergedSync: Record<string, unknown> = {};
  if (baseMeta?.sync?.chats || localMeta?.sync?.chats || remoteMeta?.sync?.chats) {
    mergedSync.chats = mergeChats(baseMeta?.sync?.chats, localMeta?.sync?.chats, remoteMeta?.sync?.chats);
  }
  mergeUnknownFields(
    mergedSync,
    conflicts,
    '/meta/sync',
    SYNC_RESERVED_KEYS,
    recordOf(baseMeta?.sync as IndexMeta | undefined),
    recordOf(localMeta?.sync as IndexMeta | undefined),
    recordOf(remoteMeta?.sync as IndexMeta | undefined),
  );
  mergedMeta.sync = mergedSync as IndexMeta['sync'];
}

function mergePastasField(
  mergedMeta: IndexMeta,
  baseMeta: IndexMeta | null | undefined,
  localMeta: IndexMeta | null | undefined,
  remoteMeta: IndexMeta | null | undefined,
): void {
  if (!baseMeta?.pastas && !localMeta?.pastas && !remoteMeta?.pastas) return;
  mergedMeta.pastas = mergePastas(baseMeta?.pastas, localMeta?.pastas, remoteMeta?.pastas);
}

/**
 * Hierarchical meta merge. Sub-objects are materialized only when some side
 * carries them, so an all-empty meta stays `{}` and never bumps `rev`.
 */
export function mergeMeta(
  baseMeta: IndexMeta | null | undefined,
  localMeta: IndexMeta | null | undefined,
  remoteMeta: IndexMeta | null | undefined,
): MergeMetaResult {
  const conflicts: MetaConflict[] = [];
  const mergedMeta: IndexMeta = {};
  mergeVaultField(mergedMeta, conflicts, recordOf(baseMeta), recordOf(localMeta), recordOf(remoteMeta));
  mergePastasField(mergedMeta, baseMeta, localMeta, remoteMeta);
  mergeSyncField(mergedMeta, conflicts, baseMeta, localMeta, remoteMeta);
  mergeUnknownFields(mergedMeta, conflicts, '/meta', META_RESERVED_KEYS, recordOf(baseMeta), recordOf(localMeta), recordOf(remoteMeta));
  conflicts.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { meta: mergedMeta, conflicts };
}
