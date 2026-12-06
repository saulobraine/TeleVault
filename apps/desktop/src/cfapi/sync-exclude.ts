'use strict';

const EXCLUDED_EXACT_NAMES = new Set([
  'desktop.ini',
  'thumbs.db',
  '.ds_store',
]);

const EXCLUDED_EXTENSIONS = [
  '.tmp',
  '.part',
  '.crdownload',
];

function isExcludedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (EXCLUDED_EXACT_NAMES.has(lower)) return true;
  if (lower.startsWith('~$')) return true;
  if (lower.startsWith('.sync_') && lower.includes('.db')) return true;
  return EXCLUDED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isExcludedPath(relPath: string): boolean {
  if (!relPath) return false;
  const segments = relPath.split(/[\\/]+/).filter((part) => part.length > 0);
  return segments.some((segment) => isExcludedSegment(segment));
}
