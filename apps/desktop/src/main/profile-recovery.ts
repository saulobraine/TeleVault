'use strict';

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

export type ProfileFileSafety = 'safe-local' | 'cloud-files' | 'unknown';
export type ProfileFileRecoveryStatus = 'copied' | 'collision' | 'cloud-files' | 'unknown' | 'missing' | 'invalid' | 'changed' | 'failed';

export interface ProfileFileRecoveryItem {
  name: string;
  maxBytes: number;
}

export interface ProfileFileRecoveryDeps {
  probe: (fullPath: string) => Promise<ProfileFileSafety> | ProfileFileSafety;
  lstat?: typeof fs.lstat;
  copyFile?: typeof fs.copyFile;
  link?: typeof fs.link;
  removeFile?: (filePath: string) => Promise<void>;
  exists?: (filePath: string) => Promise<boolean>;
  onCleanupResidual?: (allowlistedName: string, errorCode: string) => void;
}

export function shouldRunGenericLegacyDataRecovery(legacyCloudFilesSource: string | undefined): boolean {
  return !legacyCloudFilesSource;
}

function sameSnapshot(a: Awaited<ReturnType<typeof fs.lstat>>, b: Awaited<ReturnType<typeof fs.lstat>>): boolean {
  return a.isFile() && b.isFile() && !a.isSymbolicLink() && !b.isSymbolicLink()
    && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export interface ProfileFileRecoveryResult {
  copied: string[];
  skipped: Array<{ name: string; status: ProfileFileRecoveryStatus }>;
  cleanupResidual?: string[];
}

/**
 * Copies only an explicit allowlist of small profile metadata into the new local
 * profile. A source is never opened until it is confirmed to be a plain local
 * file; unknown Cloud Files state fails closed. The source is never modified.
 */
export async function recoverSafeProfileFiles(
  sourceDataDir: string,
  targetDataDir: string,
  allowlist: readonly ProfileFileRecoveryItem[],
  deps: ProfileFileRecoveryDeps,
): Promise<ProfileFileRecoveryResult> {
  const copied: string[] = [];
  const skipped: Array<{ name: string; status: ProfileFileRecoveryStatus }> = [];
  const cleanupResidual: string[] = [];
  if (path.resolve(sourceDataDir).toLowerCase() === path.resolve(targetDataDir).toLowerCase()) {
    return { copied, skipped: allowlist.map(({ name }) => ({ name, status: 'collision' })) };
  }
  const lstat = deps.lstat ?? fs.lstat;
  const copyFile = deps.copyFile ?? fs.copyFile;
  const link = deps.link ?? fs.link;
  const removeFile = deps.removeFile ?? ((filePath) => fs.rm(filePath, { force: true }).then(() => {}));
  const exists = deps.exists ?? (async (filePath) => fs.access(filePath).then(() => true, () => false));
  const removeStaging = async (staging: string, allowlistedName: string): Promise<void> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await removeFile(staging);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    cleanupResidual.push(allowlistedName);
    const code = String((lastError as NodeJS.ErrnoException | undefined)?.code || 'ERROR').slice(0, 32);
    try { deps.onCleanupResidual?.(allowlistedName, code); } catch { /* diagnostics cannot affect recovery */ }
  };
  for (const item of allowlist) {
    if (path.basename(item.name) !== item.name || item.name === '.' || item.name === '..') {
      skipped.push({ name: item.name, status: 'invalid' });
      continue;
    }
    const source = path.join(sourceDataDir, item.name);
    const target = path.join(targetDataDir, item.name);
    try {
      const initial = await lstat(source);
      if (!initial.isFile() || initial.isSymbolicLink() || initial.size <= 0 || initial.size > item.maxBytes) {
        skipped.push({ name: item.name, status: 'invalid' });
        continue;
      }
      let safety = await deps.probe(source);
      if (safety !== 'safe-local') {
        skipped.push({ name: item.name, status: safety === 'cloud-files' ? 'cloud-files' : 'unknown' });
        continue;
      }
      if (await exists(target)) {
        skipped.push({ name: item.name, status: 'collision' });
        continue;
      }

      // Reduce, but cannot eliminate, Windows pathname TOCTOU without a native
      // no-follow handle+copy primitive. Require exclusive profile ownership while
      // this runs (only one TeleVault instance), revalidate file identity/metadata
      // and re-probe Cloud Files immediately before and after staging the copy.
      const beforeCopy = await lstat(source);
      safety = await deps.probe(source);
      if (!sameSnapshot(initial, beforeCopy) || safety !== 'safe-local') {
        skipped.push({ name: item.name, status: safety === 'cloud-files' ? 'cloud-files' : safety === 'unknown' ? 'unknown' : 'changed' });
        continue;
      }

      const staging = path.join(targetDataDir, `.${item.name}.recovery-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
      try {
        await copyFile(source, staging, fs.constants.COPYFILE_EXCL);
        const afterCopy = await lstat(source);
        safety = await deps.probe(source);
        if (!sameSnapshot(initial, afterCopy) || safety !== 'safe-local') {
          await removeStaging(staging, item.name);
          skipped.push({ name: item.name, status: safety === 'cloud-files' ? 'cloud-files' : safety === 'unknown' ? 'unknown' : 'changed' });
          continue;
        }
        // Same-volume hard-link publication is atomic and exclusive: it either
        // installs the complete staged file or leaves the destination untouched.
        // EEXIST therefore never overwrites a concurrent writer's target.
        await link(staging, target);
        await removeStaging(staging, item.name);
        copied.push(item.name);
      } catch (error) {
        await removeStaging(staging, item.name);
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') skipped.push({ name: item.name, status: 'missing' });
      else if ((error as NodeJS.ErrnoException).code === 'EEXIST') skipped.push({ name: item.name, status: 'collision' });
      else skipped.push({ name: item.name, status: 'failed' });
    }
  }
  return { copied, skipped, cleanupResidual };
}
