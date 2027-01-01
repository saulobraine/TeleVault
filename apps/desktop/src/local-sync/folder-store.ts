'use strict';

import crypto = require('node:crypto');
import os = require('node:os');
import path = require('node:path');
import {
  buildExclusionsList,
  isSameOrSubpath,
  normalizeWindowsPath,
  pathsOverlap,
} from './exclude-policy';
import type {
  AddLocalRootInput,
  LocalRootConfig,
  LocalRootMode,
  LocalRootPreview,
  PreviewLocalRootInput,
} from './types';

export const COMPUTERS_REMOTE_PREFIX = '/Computadores';

export function sanitizeSegment(rawSegment: string, fallback: string): string {
  const cleaned = rawSegment
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

export function validateLocalRootMode(rawMode: unknown): LocalRootMode {
  if (rawMode === 'backup' || rawMode === 'mirror') return rawMode;
  throw new Error('Modo inválido. Escolha "backup" ou "mirror".');
}

const MAX_LOCAL_PATH_LENGTH = 4096;

function rejectUnsafePath(trimmed: string): void {
  if (!trimmed) throw new Error('Informe um caminho local válido.');
  if (trimmed.length > MAX_LOCAL_PATH_LENGTH) {
    throw new Error('Caminho local excede o limite máximo permitido.');
  }
  if (/[\x00-\x1f]/.test(trimmed)) {
    throw new Error('Caminho contém caractere de controle inválido.');
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new Error('Caminhos de rede UNC não são suportados.');
  }
  const withoutDrivePrefix = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (withoutDrivePrefix.includes(':')) {
    throw new Error('Fluxos alternativos de dados (ADS) não são permitidos.');
  }
  const segments = withoutDrivePrefix.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    throw new Error('Caminho com navegação relativa (..) não é permitido.');
  }
}

export function validateAndNormalizeLocalPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') throw new Error('Caminho local inválido.');
  const trimmed = rawPath.trim();
  rejectUnsafePath(trimmed);
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new Error('Informe um caminho absoluto do Windows (ex.: D:\\Fotos ou C:\\).');
  }
  if (!/^[A-Za-z]:[\\/]/.test(trimmed) && !path.isAbsolute(trimmed)) {
    throw new Error('Informe um caminho absoluto do Windows (ex.: D:\\Fotos ou C:\\).');
  }
  return normalizeWindowsPath(trimmed);
}

export function isDriveRootPath(normalizedPath: string): boolean {
  return /^[A-Z]:\\$/i.test(normalizedPath);
}

export function isSystemDrivePath(normalizedPath: string, envSystemDrive?: string): boolean {
  if (!isDriveRootPath(normalizedPath)) return false;
  const systemLetter = (envSystemDrive ?? process.env.SystemDrive ?? 'C:')
    .trim()
    .toUpperCase()
    .slice(0, 1);
  return normalizedPath.slice(0, 1).toUpperCase() === systemLetter;
}

export function suggestDisplayName(normalizedPath: string, explicitName?: string): string {
  const trimmed = typeof explicitName === 'string' ? explicitName.trim() : '';
  if (trimmed) return sanitizeSegment(trimmed, 'Pasta');
  if (isDriveRootPath(normalizedPath)) return `Drive ${normalizedPath.slice(0, 1).toUpperCase()}`;
  const baseName = path.win32.basename(normalizedPath);
  return sanitizeSegment(baseName, 'Pasta');
}

export function buildRemoteRootPath(hostname: string, displayName: string, rootId: string): string {
  const safeHost = sanitizeSegment(hostname, 'Computador');
  const safeName = sanitizeSegment(displayName, 'Pasta');
  const shortId = sanitizeSegment(rootId.slice(0, 8), 'root');
  return `${COMPUTERS_REMOTE_PREFIX}/${safeHost}/${safeName} (${shortId})`;
}

export function isValidComputersRemotePrefix(remotePath: string): boolean {
  if (typeof remotePath !== 'string' || !remotePath || /[\x00-\x1f]/.test(remotePath)) return false;
  const normalized = remotePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized.startsWith('/') || normalized.includes('//')) return false;
  const parts = normalized.slice(1).split('/');
  if (parts.length !== 3) return false;
  if (parts[0].toLowerCase() !== COMPUTERS_REMOTE_PREFIX.slice(1).toLowerCase()) return false;
  return parts.every((segment) => {
    const trimmed = segment.trim();
    return trimmed.length > 0 && trimmed !== '.' && trimmed !== '..';
  });
}

export function deriveRootId(normalizedPath: string, hostname: string): string {
  const seed = `${hostname.toLowerCase()}|${normalizedPath.toLowerCase()}`;
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

export interface FolderStoreDeps {
  getRoots: () => LocalRootConfig[];
  saveRoots: (roots: LocalRootConfig[]) => void;
  getProtectedRoots: () => string[];
  hostname?: string;
  systemDrive?: string;
  now?: () => number;
}

function buildWarnings(isDrive: boolean, isSystemDrive: boolean, mode: LocalRootMode): string[] {
  const warnings: string[] = [];
  if (isSystemDrive) {
    warnings.push('Drive do sistema selecionado: pastas críticas do Windows serão excluídas automaticamente.');
  }
  if (isDrive && !isSystemDrive) {
    warnings.push('Sincronização de drive inteiro pode levar mais tempo na varredura inicial.');
  }
  if (mode === 'mirror') {
    warnings.push('Modo espelho propaga alterações e deleções entre o computador e o Telegram.');
  }
  return warnings;
}

export function findOverlappingRoot(
  roots: readonly LocalRootConfig[],
  candidatePath: string,
): LocalRootConfig | undefined {
  return roots.find((existing) => pathsOverlap(existing.localPath, candidatePath));
}

function assertNotProtectedRoot(normalizedPath: string, protectedRoots: readonly string[]): void {
  for (const protectedRoot of protectedRoots) {
    if (!protectedRoot.trim()) continue;
    if (isSameOrSubpath(protectedRoot, normalizedPath)) {
      throw new Error('Não é permitido sincronizar a pasta de dados ou o SyncRoot do TeleVault.');
    }
  }
}

export class LocalRootStore {
  private readonly _deps: FolderStoreDeps;

  constructor(deps: FolderStoreDeps) {
    this._deps = deps;
  }

  private _hostname(): string {
    return this._deps.hostname ?? os.hostname();
  }

  list(): LocalRootConfig[] {
    return this._deps.getRoots().map((root) => ({
      ...root,
      customExclusions: [...root.customExclusions],
    }));
  }

  get(id: string): LocalRootConfig | undefined {
    return this.list().find((root) => root.id === id);
  }

  preview(input: PreviewLocalRootInput): LocalRootPreview {
    const mode = validateLocalRootMode(input.mode);
    const normalizedPath = validateAndNormalizeLocalPath(input.localPath);
    const protectedRoots = this._deps.getProtectedRoots();
    assertNotProtectedRoot(normalizedPath, protectedRoots);
    const isDrive = isDriveRootPath(normalizedPath);
    const isSystemDrive = isSystemDrivePath(normalizedPath, this._deps.systemDrive);
    const suggestedName = suggestDisplayName(normalizedPath, input.displayName);
    const rootId = deriveRootId(normalizedPath, this._hostname());
    const remotePath = buildRemoteRootPath(this._hostname(), suggestedName, rootId);
    const exclusions = buildExclusionsList({
      isDrive,
      isSystemDrive,
      protectedRoots,
      ignoreDevArtifacts: Boolean(input.ignoreDevArtifacts),
    });
    const overlap = findOverlappingRoot(this._deps.getRoots(), normalizedPath);
    const warnings = buildWarnings(isDrive, isSystemDrive, mode);
    if (overlap) {
      warnings.push(`Conflito de sobreposição com a raiz existente: ${overlap.localPath}`);
    }
    return {
      normalizedPath,
      isDrive,
      isSystemDrive,
      suggestedName,
      remotePath,
      exclusions,
      warnings,
      ...(overlap ? { overlapWith: overlap.localPath } : {}),
    };
  }

  add(input: AddLocalRootInput): LocalRootConfig {
    const ignoreDevArtifacts = Boolean(input.ignoreDevArtifacts);
    const preview = this.preview({
      localPath: input.localPath,
      mode: input.mode,
      displayName: input.displayName,
      ignoreDevArtifacts,
    });
    if (preview.overlapWith) {
      throw new Error(`Esta pasta se sobrepõe à raiz já configurada: ${preview.overlapWith}`);
    }
    const id = deriveRootId(preview.normalizedPath, this._hostname());
    const customExclusions = Array.isArray(input.customExclusions)
      ? input.customExclusions.map((item) => String(item).trim()).filter(Boolean)
      : [];
    const created: LocalRootConfig = {
      id,
      localPath: preview.normalizedPath,
      displayName: preview.suggestedName,
      remotePath: preview.remotePath,
      mode: input.mode,
      isDrive: preview.isDrive,
      isSystemDrive: preview.isSystemDrive,
      paused: false,
      ignoreDevArtifacts,
      customExclusions,
      createdAt: (this._deps.now ?? Date.now)(),
    };
    const next = [...this._deps.getRoots(), created];
    this._deps.saveRoots(next);
    return { ...created, customExclusions: [...created.customExclusions] };
  }

  updateMode(id: string, modeInput: LocalRootMode): LocalRootConfig {
    const mode = validateLocalRootMode(modeInput);
    const roots = this._deps.getRoots();
    const index = roots.findIndex((root) => root.id === id);
    if (index < 0) throw new Error('Pasta local não encontrada.');
    const updated: LocalRootConfig = { ...roots[index], mode };
    const next = roots.slice();
    next[index] = updated;
    this._deps.saveRoots(next);
    return { ...updated, customExclusions: [...updated.customExclusions] };
  }

  setPaused(id: string, paused: boolean): LocalRootConfig {
    const roots = this._deps.getRoots();
    const index = roots.findIndex((root) => root.id === id);
    if (index < 0) throw new Error('Pasta local não encontrada.');
    const updated: LocalRootConfig = { ...roots[index], paused: Boolean(paused) };
    const next = roots.slice();
    next[index] = updated;
    this._deps.saveRoots(next);
    return { ...updated, customExclusions: [...updated.customExclusions] };
  }

  remove(id: string): LocalRootConfig {
    const roots = this._deps.getRoots();
    const target = roots.find((root) => root.id === id);
    if (!target) throw new Error('Pasta local não encontrada.');
    const next = roots.filter((root) => root.id !== id);
    this._deps.saveRoots(next);
    return { ...target, customExclusions: [...target.customExclusions] };
  }
}

export function normalizeStoredLocalRoots(raw: unknown): LocalRootConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: LocalRootConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Partial<LocalRootConfig>;
    if (typeof candidate.id !== 'string' || !candidate.id.trim()) continue;
    if (typeof candidate.localPath !== 'string' || !candidate.localPath.trim()) continue;
    if (typeof candidate.remotePath !== 'string' || !candidate.remotePath.trim()) continue;
    let localPath: string;
    try {
      localPath = validateAndNormalizeLocalPath(candidate.localPath);
    } catch {
      continue;
    }
    const remotePath = candidate.remotePath.trim();
    if (!isValidComputersRemotePrefix(remotePath)) continue;
    const mode: LocalRootMode = candidate.mode === 'mirror' ? 'mirror' : 'backup';
    const customExclusions = Array.isArray(candidate.customExclusions)
      ? candidate.customExclusions.map((entry) => String(entry).trim()).filter(Boolean)
      : [];
    out.push({
      id: candidate.id.trim(),
      localPath,
      displayName: typeof candidate.displayName === 'string' && candidate.displayName.trim()
        ? candidate.displayName.trim()
        : suggestDisplayName(localPath),
      remotePath,
      mode,
      isDrive: Boolean(candidate.isDrive),
      isSystemDrive: Boolean(candidate.isSystemDrive),
      paused: Boolean(candidate.paused),
      ...(candidate.ignoreDevArtifacts === true ? { ignoreDevArtifacts: true } : {}),
      customExclusions,
      createdAt: Number(candidate.createdAt) || 0,
    });
  }
  return out;
}
