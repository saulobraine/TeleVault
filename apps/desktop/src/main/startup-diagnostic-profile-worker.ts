'use strict';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { probeCloudFilesAncestor, probeProfileFileSafety } from './electron-user-data';
import { resolveDataDir } from './bootstrap-paths';
import type { DiagnosticDisplayStatus } from './startup-diagnostic';
import * as brand from '../brand';

interface WorkerInput { sourceProfile: string }

export interface DiagnosticFileStat {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  size: number;
  dev?: number;
  ino?: number;
  mtimeMs?: number;
  ctimeMs?: number;
}

export interface DiagnosticProfileInspectionDeps {
  getDataDir: (userDataDir: string) => string;
  localIndexFileName: string;
  probePath: (fullPath: string) => 'safe-local' | 'cloud-files' | 'unknown';
  lstat: (fullPath: string) => DiagnosticFileStat;
}

function blockedProfileStatus(state: 'safe-local' | 'cloud-files' | 'unknown'): DiagnosticDisplayStatus {
  return { sourceProfile: state === 'cloud-files' ? 'blocked-cloud-files' : 'blocked-unknown' };
}

export function inspectDiagnosticProfileWithDeps(sourceProfile: string, deps: DiagnosticProfileInspectionDeps): DiagnosticDisplayStatus {
  const rootSafety = deps.probePath(sourceProfile);
  if (rootSafety !== 'safe-local') return blockedProfileStatus(rootSafety);
  const dataDir = deps.getDataDir(sourceProfile);
  const dataDirSafety = deps.probePath(dataDir);
  if (dataDirSafety !== 'safe-local') return blockedProfileStatus(dataDirSafety);
  const configFile = path.join(dataDir, 'config.json');
  const initialConfigSafety = deps.probePath(configFile);
  if (initialConfigSafety !== 'safe-local') return blockedProfileStatus(initialConfigSafety);
  try {
    const configStat = deps.lstat(configFile);
    if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.size <= 0 || configStat.size > 2 * 1024 * 1024) {
      return { sourceProfile: 'safe-no-config' };
    }
    // Diagnostic mode intentionally never opens or reads config bytes. Recheck
    // the pathname after lstat so a probe state change fails closed; reported
    // metadata is limited to existence and byte length.
    const configSafetyAfterStat = deps.probePath(configFile);
    if (configSafetyAfterStat !== 'safe-local') return blockedProfileStatus(configSafetyAfterStat);
    const indexPath = path.join(dataDir, deps.localIndexFileName);
    const indexSafety = deps.probePath(indexPath);
    let localIndexPresent = false;
    let localIndexSizeBytes: number | undefined;
    if (indexSafety === 'safe-local') {
      try {
        const indexStat = deps.lstat(indexPath);
        localIndexPresent = indexStat.isFile() && !indexStat.isSymbolicLink();
        if (localIndexPresent) localIndexSizeBytes = indexStat.size;
      } catch {
        localIndexPresent = false;
      }
    }
    return { sourceProfile: 'safe-config', configSizeBytes: configStat.size, localIndexPresent, localIndexSizeBytes };
  } catch {
    return { sourceProfile: 'safe-no-config' };
  }
}

export function inspectDiagnosticProfile(sourceProfile: string): DiagnosticDisplayStatus {
  return inspectDiagnosticProfileWithDeps(sourceProfile, {
    getDataDir: (userDataDir) => resolveDataDir(userDataDir),
    localIndexFileName: brand.localIndexFileName,
    probePath: (targetPath) => targetPath === sourceProfile
      ? probeCloudFilesAncestor(targetPath)
      : probeProfileFileSafety(targetPath),
    lstat: (targetPath) => fs.lstatSync(targetPath),
  });
}

if (!isMainThread && parentPort) {
  try {
    const input = workerData as WorkerInput;
    parentPort.postMessage(inspectDiagnosticProfile(String(input?.sourceProfile || '')));
  } catch {
    parentPort.postMessage({ sourceProfile: 'blocked-unknown' } satisfies DiagnosticDisplayStatus);
  }
}
