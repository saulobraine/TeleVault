'use strict';
// Pure, side-effect-free publication merge for the headless upload-only CLI.
// It never reads files, never talks to Telegram, and never deletes anything.
import { keyOf } from '../index-store';
import { indexNodeVersionToken } from '../index-store/version';
import type { IndexJson, IndexNode } from '../index-store';

export interface TouchedUpload {
  /** Canonical index path, e.g. "/docs/a.txt". */
  readonly path: string;
  /** Index version observed before the PUT; null means the path had to be absent. */
  readonly expectedVersion: string | null;
  readonly uploadedNode: IndexNode;
}

export type PublicationPlan =
  | { readonly status: 'ready'; readonly json: IndexJson; readonly touchedPaths: readonly string[] }
  | { readonly status: 'conflict'; readonly path: string; readonly reason: string };

function cloneNode(node: IndexNode): IndexNode {
  return JSON.parse(JSON.stringify(node)) as IndexNode;
}

/**
 * Applies the touched uploads (plus adopted already-uploaded nodes) onto the freshest remote index. Adopted nodes carry the same expected-version rule: the caller must have verified fingerprint equality with disk (planner unchanged-by-local-index), and a concurrent remote creation still aborts as conflict. Unrelated remote
 * nodes are kept verbatim; a touched path whose remote version moved since the PUT
 * aborts the whole publication as a conflict so nothing is silently overwritten.
 * Old parts and the previous index message are never removed here.
 */
export function planPublication(remote: IndexJson, touched: readonly TouchedUpload[], adopted: readonly TouchedUpload[] = []): PublicationPlan {
  const remoteNodes = new Map<string, IndexNode>();
  for (const node of remote.nodes || []) {
    if (node.path !== '/') remoteNodes.set(keyOf(node.path), node);
  }

  const entries = [...touched, ...adopted];
  const touchedKeys = new Set<string>();
  for (const item of entries) {
    const key = keyOf(item.path);
    const current = remoteNodes.get(key) ?? null;
    if (indexNodeVersionToken(current) !== item.expectedVersion) {
      return {
        status: 'conflict',
        path: item.path,
        reason: item.expectedVersion === null ? 'remote-entry-created-elsewhere' : 'remote-changed-elsewhere',
      };
    }
    touchedKeys.add(key);
  }

  const nodes: IndexNode[] = [];
  for (const node of remote.nodes || []) {
    if (node.path === '/') continue;
    if (touchedKeys.has(keyOf(node.path))) continue;
    nodes.push(cloneNode(node));
  }
  const seenEntryKeys = new Set<string>();
  for (const item of entries) {
    const key = keyOf(item.path);
    if (seenEntryKeys.has(key)) continue;
    seenEntryKeys.add(key);
    nodes.push(cloneNode(item.uploadedNode));
  }

  const meta = remote.meta ? (JSON.parse(JSON.stringify(remote.meta)) as IndexJson['meta']) : {};
  const json: IndexJson = {
    app: remote.app,
    version: remote.version,
    rev: (Number(remote.rev) || 0) + 1,
    nodes,
    meta,
  };
  return { status: 'ready', json, touchedPaths: entries.map((item) => item.path) };
}
