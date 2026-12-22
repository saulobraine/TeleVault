'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';

export type ContextItemType = 'file' | 'dir';
export interface ContextIndexNode { type?: string; }
export interface ContextIndexReader { get(indexPath: string): ContextIndexNode | null | undefined; }

export function normalizeContextPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    throw new Error('Caminho inválido.');
  }
  const value = rawPath.replace(/\\/g, '/');
  if (value.startsWith('//') || /^[a-zA-Z]:/.test(value)) throw new Error('Caminho absoluto não é permitido.');
  const segments = value.replace(/^\/+/, '').split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes(':'))) {
    throw new Error('Caminho contém segmento inválido.');
  }
  return segments.join('/');
}

export function classifyContextItem(syncRootPath: string, relPath: string, index?: ContextIndexReader | null): ContextItemType {
  const indexed = index?.get(`/${relPath}`);
  const root = path.resolve(syncRootPath);
  const absolute = path.resolve(root, ...relPath.split('/'));
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Caminho fora do SyncRoot.');

  let current = root;
  try {
    const rootStats = fs.lstatSync(root);
    if (rootStats.isSymbolicLink()) throw new Error('A raiz do SyncRoot não pode ser link simbólico.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const segments = relPath.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stats: fs.Stats;
    try { stats = fs.lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (indexed?.type === 'dir') return 'dir';
        if (indexed?.type === 'file') return 'file';
        throw new Error('Não foi possível classificar o item: ausente do índice e do disco.');
      }
      throw error;
    }
    if (stats.isSymbolicLink()) throw new Error('Links simbólicos e junctions não são permitidos em ações de contexto.');
    if (i < segments.length - 1 && !stats.isDirectory()) throw new Error('Um segmento ancestral do caminho não é diretório.');
    if (i === segments.length - 1) {
      if (stats.isDirectory()) return 'dir';
      if (stats.isFile()) return 'file';
      throw new Error('Tipo de item não suportado.');
    }
  }
  if (indexed?.type === 'dir') return 'dir';
  if (indexed?.type === 'file') return 'file';
  throw new Error('Não foi possível classificar o item.');
}

interface PendingLock {
  path: string;
  acquired: () => void;
}
export class ContextPathLock {
  private readonly active = new Set<string>();
  private readonly pending: PendingLock[] = [];

  async run<T>(relPath: string, operation: () => Promise<T>): Promise<T> {
    const key = normalizeContextPath(relPath).toLowerCase();
    await new Promise<void>((resolve) => {
      this.pending.push({ path: key, acquired: resolve });
      this.pump();
    });
    try { return await operation(); }
    finally {
      this.active.delete(key);
      this.pump();
    }
  }

  private pump(): void {
    for (let i = 0; i < this.pending.length;) {
      const candidate = this.pending[i];
      const blockedByActive = [...this.active].some((active) => overlaps(candidate.path, active));
      const blockedByEarlier = this.pending.slice(0, i).some((earlier) => overlaps(candidate.path, earlier.path));
      if (blockedByActive || blockedByEarlier) { i++; continue; }
      this.pending.splice(i, 1);
      this.active.add(candidate.path);
      candidate.acquired();
    }
  }
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}
