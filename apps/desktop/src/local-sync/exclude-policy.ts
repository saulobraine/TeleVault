'use strict';

import path = require('node:path');

export const SYSTEM_DRIVE_EXCLUSIONS: readonly string[] = Object.freeze([
  '$Recycle.Bin',
  'System Volume Information',
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys',
  'DumpStack.log.tmp',
]);

export const EXTRA_SYSTEM_EXCLUSIONS: readonly string[] = Object.freeze([
  'Recovery',
  'Config.Msi',
  'PerfLogs',
  'bootmgr',
  'BOOTNXT',
  'Windows/Temp',
  'Windows/SoftwareDistribution/Download',
]);

export const NOISE_FILE_NAMES: readonly string[] = Object.freeze([
  'desktop.ini',
  'thumbs.db',
  '.ds_store',
]);

export const NOISE_EXTENSIONS: readonly string[] = Object.freeze([
  '.tmp',
  '.part',
  '.crdownload',
]);

/**
 * Common VCS, dependency, build, cache and temporary directories typically
 * ignored by `.gitignore` across JS/TS, Python, Rust, Java, .NET and IDEs.
 */
export const DEFAULT_IGNORED_DIRS: readonly string[] = Object.freeze([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'coverage',
  '.gradle',
  'bin',
  'obj',
  '.idea',
  '.vscode',
]);

export interface ExcludePolicyInput {
  isDrive: boolean;
  isSystemDrive: boolean;
  protectedRoots: readonly string[];
  /** When true, ignores common VCS, dependency, build, cache and IDE directories. Defaults to false. */
  ignoreDevArtifacts?: boolean;
  customExclusions?: readonly string[];
}

export function normalizeWindowsPath(rawPath: string): string {
  const replaced = rawPath.replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(replaced)) return `${replaced.toUpperCase()}\\`;
  if (/^[A-Za-z]:\\/.test(replaced)) return `${replaced[0].toUpperCase()}${replaced.slice(1)}`;
  return replaced;
}

export function isSameOrSubpath(parentPath: string, candidatePath: string): boolean {
  const normalizedParent = normalizeWindowsPath(parentPath).toLowerCase();
  const normalizedCandidate = normalizeWindowsPath(candidatePath).toLowerCase();
  if (normalizedParent === normalizedCandidate) return true;
  const prefix = normalizedParent.endsWith('\\') ? normalizedParent : `${normalizedParent}\\`;
  return normalizedCandidate.startsWith(prefix);
}

export function pathsOverlap(firstPath: string, secondPath: string): boolean {
  return isSameOrSubpath(firstPath, secondPath) || isSameOrSubpath(secondPath, firstPath);
}

function normalizeRelativeSegmentPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function normalizeRule(rule: string): string {
  return normalizeRelativeSegmentPath(rule.trim()).toLowerCase();
}

function segmentMatchesNoise(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (NOISE_FILE_NAMES.includes(lower)) return true;
  if (lower.startsWith('~$')) return true;
  return NOISE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function pathMatchesRule(normalizedRel: string, segments: readonly string[], rule: string): boolean {
  if (!rule) return false;
  if (rule.includes('/')) {
    return normalizedRel === rule || normalizedRel.startsWith(`${rule}/`);
  }
  return segments.some((segment) => segment === rule);
}

export function buildExclusionsList(input: ExcludePolicyInput): string[] {
  const collected: string[] = [...SYSTEM_DRIVE_EXCLUSIONS];
  if (input.isSystemDrive) collected.push(...EXTRA_SYSTEM_EXCLUSIONS);
  if (input.ignoreDevArtifacts) collected.push(...DEFAULT_IGNORED_DIRS);
  for (const protectedRoot of input.protectedRoots) {
    if (protectedRoot.trim()) collected.push(normalizeWindowsPath(protectedRoot));
  }
  for (const custom of input.customExclusions ?? []) {
    const cleaned = custom.trim();
    if (cleaned) collected.push(cleaned);
  }
  return Array.from(new Set(collected));
}

export interface ExcludePolicy {
  readonly rules: readonly string[];
  isExcluded(absolutePath: string, relativePath: string): boolean;
}

export function createExcludePolicy(input: ExcludePolicyInput): ExcludePolicy {
  const displayRules = buildExclusionsList(input);
  const protectedRoots = input.protectedRoots.filter((item) => item.trim().length > 0);
  const hardRules = SYSTEM_DRIVE_EXCLUSIONS.map(normalizeRule);
  const devArtifactRules = input.ignoreDevArtifacts ? DEFAULT_IGNORED_DIRS.map(normalizeRule) : [];
  const systemRules = input.isSystemDrive ? EXTRA_SYSTEM_EXCLUSIONS.map(normalizeRule) : [];
  const customRules = (input.customExclusions ?? []).map(normalizeRule).filter(Boolean);
  const allSegmentRules = [...hardRules, ...devArtifactRules, ...systemRules, ...customRules];

  return {
    rules: displayRules,
    isExcluded(absolutePath: string, relativePath: string): boolean {
      const normalizedAbs = absolutePath ? normalizeWindowsPath(absolutePath) : '';
      if (normalizedAbs && protectedRoots.some((root) => isSameOrSubpath(root, normalizedAbs))) {
        return true;
      }
      const normalizedRel = normalizeRelativeSegmentPath(relativePath).toLowerCase();
      if (!normalizedRel) return false;
      const segments = normalizedRel.split('/');
      if (segments.some(segmentMatchesNoise)) return true;
      return allSegmentRules.some((rule) => pathMatchesRule(normalizedRel, segments, rule));
    },
  };
}

export function resolveSafeRelativePath(rootPath: string, absolutePath: string): string {
  const relative = path.relative(rootPath, absolutePath);
  return normalizeRelativeSegmentPath(relative);
}

const LOCKED_ERROR_CODES = new Set([
  'EBUSY',
  'EPERM',
  'EACCES',
  'SHARING_VIOLATION',
]);

export function isLockedFileError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = String((error as { code?: unknown }).code ?? '').toUpperCase();
  if (LOCKED_ERROR_CODES.has(code)) return true;
  const message = String((error as { message?: unknown }).message ?? '').toUpperCase();
  return message.includes('SHARING_VIOLATION') || message.includes('0X80070020');
}
