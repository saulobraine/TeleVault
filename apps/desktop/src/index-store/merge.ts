'use strict';
// Pure, deterministic 3-way merge of decrypted index documents (base, local, remote).
// No IO, no shared state, no mutation of the inputs. Entry identity for rename
// detection is the file node's `fileId`; renaming a node keeps that id.
//
// Conflict policy is fail-closed: a contested entry never picks a silent winner.
// It blocks the whole merge: the outcome carries no document at all, so
// publishing a contested index is impossible through this API.
//
// Meta merge lives in `./merge-meta`: monotonic routing state (`sync.chats`,
// `pastas`) converges like production `sync.ts`; a vault changed on both
// sides — or any divergent scalar/unknown key — fails closed as a blocked
// meta conflict. Callers must not publish while `metaConflicts` is non-empty.

import { keyOf, parentOf } from './paths';
import { mergeMeta, metaEqual } from './merge-meta';
import type { MetaConflict } from './merge-meta';
import type { IndexJson, IndexMeta, IndexNode } from './types';

export type { MetaConflict } from './merge-meta';

export type MergeConflictType =
  | 'create-create'
  | 'modify-modify'
  | 'delete-modify'
  | 'rename-collision'
  | 'move-modify'
  | 'move-move'
  | 'invalid-tree';

export interface MergeConflict {
  path: string;
  type: MergeConflictType;
  local: IndexNode | null;
  remote: IndexNode | null;
  resolution: 'blocked';
  destination?: string;
  source?: string;
  reason?: IndexTreeIssueReason;
}

export type IndexTreeIssueReason = 'duplicate-path' | 'duplicate-file-id' | 'file-parent' | 'invalid-path';

export interface IndexTreeIssue {
  path: string;
  relatedPath?: string;
  reason: IndexTreeIssueReason;
}

export interface MergeReady {
  status: 'ready';
  document: { rev: number; nodes: IndexNode[]; meta: IndexMeta };
}

export interface MergeBlocked {
  status: 'blocked';
  conflicts: MergeConflict[];
  metaConflicts: MetaConflict[];
}

/** Discriminated outcome: a blocked merge carries no document to publish. */
export type MergeIndexOutcome = MergeReady | MergeBlocked;

interface MergeMove {
  from: string;
  node: IndexNode;
}

function cloneNode(node: IndexNode): IndexNode {
  return JSON.parse(JSON.stringify(node)) as IndexNode;
}

/** Content signature: equal signatures mean "same entry", never "same object". */
function signature(node: IndexNode | undefined): string | null {
  if (!node) return null;
  if (node.type === 'dir') return 'd';
  return JSON.stringify([
    node.type ?? null,
    node.size ?? null,
    node.parts ?? null,
    node.mtime ?? null,
    node.fileId ?? null,
    node.wrappedKey ?? null,
  ]);
}

/**
 * Validate the document before Map-based merging can collapse duplicate keys.
 * Missing parent directories are allowed because the index may use implicit
 * directories; a materialized parent must, however, be a directory.
 */
export function validateIndexTree(document: IndexJson | null | undefined): IndexTreeIssue[] {
  const issues: IndexTreeIssue[] = [];
  const nodes = document?.nodes || [];
  const byPath = new Map<string, IndexNode>();
  const byFileId = new Map<string, string>();
  for (const node of nodes) {
    if (!node || typeof node.path !== 'string' || !node.path.trim()) {
      issues.push({ path: '/', reason: 'invalid-path' });
      continue;
    }
    const key = keyOf(node.path);
    // IndexStore may materialize a synthetic root directory; it is not a
    // mergeable entry, but it is valid and must not block coordinator merges.
    if (key === '/') {
      if (node.type !== 'dir') issues.push({ path: node.path, reason: 'invalid-path' });
      continue;
    }
    const previous = byPath.get(key);
    if (previous) {
      issues.push({ path: node.path, relatedPath: previous.path, reason: 'duplicate-path' });
      continue;
    }
    byPath.set(key, node);
    if (node.type !== 'file' && node.type !== 'dir') {
      issues.push({ path: node.path, reason: 'invalid-path' });
      continue;
    }
    if (node.type !== 'file') continue;
    if (typeof node.fileId !== 'string' || !node.fileId.trim()) continue;
    const previousPath = byFileId.get(node.fileId);
    if (previousPath) {
      issues.push({ path: node.path, relatedPath: previousPath, reason: 'duplicate-file-id' });
      continue;
    }
    byFileId.set(node.fileId, node.path);
  }
  for (const node of nodes) {
    if (!node || typeof node.path !== 'string' || !node.path.trim()) continue;
    const parent = byPath.get(keyOf(parentOf(node.path)));
    if (parent?.type === 'file') {
      issues.push({ path: node.path, relatedPath: parent.path, reason: 'file-parent' });
    }
  }
  return issues;
}

function treeIssueConflicts(
  base: IndexJson | null | undefined,
  local: IndexJson | null | undefined,
  remote: IndexJson | null | undefined,
): MergeConflict[] {
  const conflicts: MergeConflict[] = [];
  const documents = [
    { document: base, side: 'base' },
    { document: local, side: 'local' },
    { document: remote, side: 'remote' },
  ] as const;
  for (const { document, side } of documents) {
    for (const issue of validateIndexTree(document)) {
      conflicts.push({
        path: issue.path,
        type: 'invalid-tree',
        local: side === 'local' ? document?.nodes?.find((node) => node && typeof node.path === 'string' && keyOf(node.path) === keyOf(issue.path)) || null : null,
        remote: side === 'remote' ? document?.nodes?.find((node) => node && typeof node.path === 'string' && keyOf(node.path) === keyOf(issue.path)) || null : null,
        resolution: 'blocked',
        ...(issue.relatedPath ? { destination: issue.relatedPath } : {}),
        reason: issue.reason,
      });
    }
  }
  return conflicts;
}

function toMap(doc: IndexJson | null | undefined): Map<string, IndexNode> {
  const map = new Map<string, IndexNode>();
  for (const node of doc?.nodes || []) {
    if (!node || typeof node.path !== 'string') continue;
    const key = keyOf(node.path);
    if (key === '/') continue;
    // Duplicate keys inside one document: last occurrence wins (array order).
    map.set(key, cloneNode(node));
  }
  return map;
}

function fileIdentity(node: IndexNode | undefined): string | null {
  if (!node) return null;
  if (node.type !== 'file') return null;
  if (typeof node.fileId !== 'string' || !node.fileId) return null;
  return node.fileId;
}

/** Maps each destination key to the base key it was moved from (same fileId). */
function detectMoves(
  base: Map<string, IndexNode>,
  side: Map<string, IndexNode>,
): Map<string, MergeMove> {
  const moves = new Map<string, MergeMove>();
  const missingByFileId = new Map<string, string>();
  for (const [baseKey, node] of base) {
    const fileId = fileIdentity(node);
    if (!fileId) continue;
    if (fileIdentity(side.get(baseKey)) === fileId) continue;
    missingByFileId.set(fileId, baseKey);
  }
  for (const [sideKey, node] of side) {
    if (base.has(sideKey)) continue;
    const fileId = fileIdentity(node);
    if (!fileId) continue;
    const from = missingByFileId.get(fileId);
    if (from === undefined) continue;
    moves.set(sideKey, { from, node });
    missingByFileId.delete(fileId);
  }
  return moves;
}

function upsertConflict(conflicts: MergeConflict[], conflict: MergeConflict): void {
  const conflictKey = keyOf(conflict.path);
  const index = conflicts.findIndex((entry) => keyOf(entry.path) === conflictKey);
  if (index >= 0) {
    conflicts[index] = conflict;
    return;
  }
  conflicts.push(conflict);
}

function resolveBoth(
  baseNode: IndexNode | undefined,
  localNode: IndexNode,
  remoteNode: IndexNode,
  conflicts: MergeConflict[],
): IndexNode | null {
  const baseSignature = signature(baseNode);
  const localSignature = signature(localNode);
  const remoteSignature = signature(remoteNode);
  if (localSignature === remoteSignature) return localNode;
  if (localSignature === baseSignature) return remoteNode;
  if (remoteSignature === baseSignature) return localNode;
  upsertConflict(conflicts, {
    path: localNode.path,
    type: baseNode ? 'modify-modify' : 'create-create',
    local: localNode,
    remote: remoteNode,
    resolution: 'blocked',
  });
  return null;
}

function resolveSingleSide(
  baseNode: IndexNode | undefined,
  presentNode: IndexNode,
  presentIsLocal: boolean,
  conflicts: MergeConflict[],
): IndexNode | null {
  if (!baseNode) return presentNode;
  if (signature(presentNode) === signature(baseNode)) return null;
  upsertConflict(conflicts, {
    path: presentNode.path,
    type: 'delete-modify',
    local: presentIsLocal ? presentNode : null,
    remote: presentIsLocal ? null : presentNode,
    resolution: 'blocked',
  });
  return null;
}

/** Rename destination already occupied by a different file: block the destination. */
function blockRenameCollisions(
  merged: Map<string, IndexNode>,
  conflicts: MergeConflict[],
  moves: Map<string, MergeMove>,
  otherSide: Map<string, IndexNode>,
  moveIsLocal: boolean,
): void {
  for (const [destination, move] of moves) {
    const occupant = otherSide.get(destination);
    if (!occupant) continue;
    if (fileIdentity(occupant) === fileIdentity(move.node)) continue;
    merged.delete(destination);
    upsertConflict(conflicts, {
      path: move.node.path,
      type: 'rename-collision',
      local: moveIsLocal ? move.node : occupant,
      remote: moveIsLocal ? occupant : move.node,
      resolution: 'blocked',
      source: move.from,
    });
  }
}

/** Move against a concurrent edit at the source path: block both ends of the move. */
function blockMoveModifies(
  merged: Map<string, IndexNode>,
  conflicts: MergeConflict[],
  moves: Map<string, MergeMove>,
  otherSide: Map<string, IndexNode>,
  base: Map<string, IndexNode>,
  moveIsLocal: boolean,
): void {
  for (const [destination, move] of moves) {
    const editedSource = otherSide.get(move.from);
    if (!editedSource) continue;
    if (signature(editedSource) === signature(base.get(move.from))) continue;
    merged.delete(destination);
    upsertConflict(conflicts, {
      path: move.from,
      type: 'move-modify',
      local: moveIsLocal ? move.node : editedSource,
      remote: moveIsLocal ? editedSource : move.node,
      resolution: 'blocked',
      destination: move.node.path,
      source: move.from,
    });
  }
}

/** Same file moved by both sides to different destinations: block both destinations. */
function blockMoveMoves(
  merged: Map<string, IndexNode>,
  conflicts: MergeConflict[],
  localMoves: Map<string, MergeMove>,
  remoteMoves: Map<string, MergeMove>,
): void {
  const localDestinationByFileId = new Map<string, string>();
  for (const [destination, move] of localMoves) {
    const fileId = fileIdentity(move.node);
    if (!fileId) continue;
    localDestinationByFileId.set(fileId, destination);
  }
  for (const [destination, move] of remoteMoves) {
    const fileId = fileIdentity(move.node);
    if (!fileId) continue;
    const localDestination = localDestinationByFileId.get(fileId);
    if (localDestination === undefined || localDestination === destination) continue;
    const localMove = localMoves.get(localDestination);
    if (!localMove) continue;
    merged.delete(localDestination);
    merged.delete(destination);
    upsertConflict(conflicts, {
      path: localMove.node.path,
      type: 'move-move',
      local: localMove.node,
      remote: move.node,
      resolution: 'blocked',
      destination: move.node.path,
      source: localMove.from,
    });
  }
}

function isSameAsRemote(
  nodes: IndexNode[],
  meta: IndexMeta,
  remoteMap: Map<string, IndexNode>,
  remoteMeta: IndexMeta | undefined,
): boolean {
  if (nodes.length !== remoteMap.size) return false;
  for (const node of nodes) {
    const remoteNode = remoteMap.get(keyOf(node.path));
    if (!remoteNode || signature(remoteNode) !== signature(node)) return false;
    if (remoteNode.path !== node.path) return false;
  }
  return metaEqual(meta, remoteMeta || {});
}

function compareByKey(leftPath: string, rightPath: string): number {
  const leftKey = keyOf(leftPath);
  const rightKey = keyOf(rightPath);
  if (leftKey === rightKey) return 0;
  return leftKey < rightKey ? -1 : 1;
}

/**
 * Deterministic, side-effect-free 3-way merge.
 *
 * - `merged.nodes` is sorted by normalized key so equal inputs always produce
 *   byte-identical documents.
 * - Contested meta fields are omitted and reported in `metaConflicts`.
 * - `rev` bumps only when the result differs from `remote`.
 * - Any conflict (node or meta) blocks the whole merge: the outcome is
 *   `blocked` with both versions carried in the conflict lists and no
 *   document, so a contested index cannot be published by construction.
 */
export function mergeIndex(
  base: IndexJson | null | undefined,
  local: IndexJson | null | undefined,
  remote: IndexJson | null | undefined,
): MergeIndexOutcome {
  const conflicts = treeIssueConflicts(base, local, remote);
  if (conflicts.length > 0) {
    return { status: 'blocked', conflicts, metaConflicts: [] };
  }
  const baseMap = toMap(base);
  const localMap = toMap(local);
  const remoteMap = toMap(remote);
  const merged = new Map<string, IndexNode>();
  const keys = [...new Set([...localMap.keys(), ...remoteMap.keys()])].sort();
  for (const key of keys) {
    const baseNode = baseMap.get(key);
    const localNode = localMap.get(key);
    const remoteNode = remoteMap.get(key);
    let picked: IndexNode | null = null;
    if (localNode && remoteNode) picked = resolveBoth(baseNode, localNode, remoteNode, conflicts);
    if (localNode && !remoteNode) picked = resolveSingleSide(baseNode, localNode, true, conflicts);
    if (remoteNode && !localNode) picked = resolveSingleSide(baseNode, remoteNode, false, conflicts);
    if (picked) merged.set(key, picked);
  }
  const localMoves = detectMoves(baseMap, localMap);
  const remoteMoves = detectMoves(baseMap, remoteMap);
  blockRenameCollisions(merged, conflicts, localMoves, remoteMap, true);
  blockRenameCollisions(merged, conflicts, remoteMoves, localMap, false);
  blockMoveModifies(merged, conflicts, localMoves, remoteMap, baseMap, true);
  blockMoveModifies(merged, conflicts, remoteMoves, localMap, baseMap, false);
  blockMoveMoves(merged, conflicts, localMoves, remoteMoves);
  const nodes = [...merged.values()].sort((a, b) => compareByKey(a.path, b.path));
  const metaResult = mergeMeta(base?.meta, local?.meta, remote?.meta);
  const sameAsRemote = isSameAsRemote(nodes, metaResult.meta, remoteMap, remote?.meta);
  const rev = Math.max(local?.rev || 0, remote?.rev || 0) + (sameAsRemote ? 0 : 1);
  const sortedConflicts = conflicts
    .slice()
    .sort((a, b) => compareByKey(a.path, b.path) || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  if (sortedConflicts.length > 0 || metaResult.conflicts.length > 0) {
    return { status: 'blocked', conflicts: sortedConflicts, metaConflicts: metaResult.conflicts };
  }
  return { status: 'ready', document: { rev, nodes, meta: metaResult.meta } };
}
