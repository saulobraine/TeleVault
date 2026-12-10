'use strict';
// Pure tree algorithms over the index node/children maps.

import { keyOf, parentOf, partTag } from './paths';
import type { IndexNode, IndexPart } from './types';

/** Mutable index state consumed by the tree algorithms. */
export interface TreeHost {
  getNode(key: string): IndexNode | undefined;
  hasNode(key: string): boolean;
  setNode(key: string, node: IndexNode): void;
  deleteNode(key: string): void;
  childKeys(key: string): string[] | undefined;
  addChildKey(dirKey: string, key: string): void;
  removeChildKey(dirKey: string, key: string): void;
  clearTree(): void;
  _insert(node: IndexNode): void;
}

export function resetTree(host: TreeHost): void {
  host.clearTree();
}

export function requireParentDir(host: TreeHost, normalizedPath: string, message: string): IndexNode {
  const parent = host.getNode(keyOf(parentOf(normalizedPath)));
  if (!parent || parent.type !== 'dir') {
    throw Object.assign(new Error(message), { code: 'ENOENT' });
  }
  return parent;
}

export function upsertFileNode(host: TreeHost, normalizedPath: string, existing: IndexNode | null, node: IndexNode): void {
  if (existing) { host.setNode(keyOf(normalizedPath), node); return; }
  host._insert(node);
}

export function removeSubtree(host: TreeHost, key: string, removed: IndexPart[]): void {
  // Iterative post-order: recursion over depth overflows the stack on deep
  // chains (20k levels reproduced RangeError). Explicit stack, same order:
  // children before parent; parts collected leaf-to-root as before.
  const stack: Array<{ key: string; visited: boolean }> = [{ key, visited: false }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const nd = host.getNode(frame.key);
    if (!nd) continue;
    if (!frame.visited) {
      stack.push({ key: frame.key, visited: true });
      if (nd.type === 'dir') {
        for (const childKey of host.childKeys(frame.key) || []) {
          stack.push({ key: childKey, visited: false });
        }
      }
      continue;
    }
    // ponytail: loop instead of push(...parts) — spreading 1e6 parts blows the stack.
    if (nd.type !== 'dir') for (const part of nd.parts || []) removed.push(part);
    host.deleteNode(frame.key);
  }
}

export function collectSubtree(host: TreeHost, key: string, items: IndexNode[] = []): IndexNode[] {
  // Iterative preorder (parent before children, sibling order preserved):
  // same result as the recursive walk without depth-bound stack growth.
  const stack: string[] = [key];
  while (stack.length > 0) {
    const currentKey = stack.pop()!;
    const nd = host.getNode(currentKey);
    if (!nd) continue;
    items.push(nd);
    if (nd.type !== 'dir') continue;
    const childKeys = host.childKeys(currentKey) || [];
    for (let i = childKeys.length - 1; i >= 0; i--) stack.push(childKeys[i]);
  }
  return items;
}

export function assertNotSelfDescendant(from: unknown, dst: string): void {
  const dstKey = keyOf(dst);
  const srcKey = keyOf(from);
  if ((dstKey + '/').startsWith(srcKey + '/') && dstKey !== srcKey) {
    throw Object.assign(new Error('Não pode mover para dentro de si mesmo'), { code: 'EINVAL' });
  }
}

export function relocateSubtree(host: TreeHost, from: unknown, srcPath: string, dst: string): void {
  const srcKey = keyOf(from);
  const items = collectSubtree(host, srcKey);
  for (const nd of items) {
    host.deleteNode(keyOf(nd.path));
  }
  host.removeChildKey(keyOf(parentOf(srcPath)), srcKey);
  for (const nd of items) {
    nd.path = dst + nd.path.slice(srcPath.length);
    host._insert(nd);
  }
}

export function collectPartTags(parts: IndexPart[] | undefined, tags: Set<string>): void {
  for (const pt of parts || []) tags.add(partTag(pt));
}