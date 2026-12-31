'use strict';

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { LocalDriveInfo, LocalDriveType } from './types';

const execFileAsync = promisify(execFile);

export interface DriveEnumerator {
  listDrives(): Promise<LocalDriveInfo[]>;
}

interface RawPowerShellDrive {
  DeviceID?: unknown;
  VolumeName?: unknown;
  Size?: unknown;
  FreeSpace?: unknown;
  DriveType?: unknown;
}

function mapDriveType(rawType: unknown): LocalDriveType {
  const numeric = Number(rawType);
  if (numeric === 2) return 'removable';
  if (numeric === 3) return 'fixed';
  if (numeric === 4) return 'network';
  return 'unknown';
}

function normalizeSystemDriveLetter(envSystemDrive: string | undefined): string {
  const raw = (envSystemDrive ?? 'C:').trim().toUpperCase();
  return raw.endsWith(':') ? raw.slice(0, 1) : raw.slice(0, 1);
}

function toDriveInfo(entry: RawPowerShellDrive, systemLetter: string): LocalDriveInfo | null {
  const deviceId = typeof entry.DeviceID === 'string' ? entry.DeviceID.trim().toUpperCase() : '';
  if (!/^[A-Z]:$/.test(deviceId)) return null;
  const letter = deviceId.slice(0, 1);
  const label = typeof entry.VolumeName === 'string' ? entry.VolumeName.trim() : '';
  const totalBytes = Math.max(0, Number(entry.Size) || 0);
  const freeBytes = Math.max(0, Number(entry.FreeSpace) || 0);
  return {
    letter,
    rootPath: `${letter}:\\`,
    label,
    totalBytes,
    freeBytes,
    driveType: mapDriveType(entry.DriveType),
    isSystemDrive: letter === systemLetter,
  };
}

export function parseDriveListJson(rawJson: string, envSystemDrive?: string): LocalDriveInfo[] {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const systemLetter = normalizeSystemDriveLetter(envSystemDrive);
  const drives: LocalDriveInfo[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const info = toDriveInfo(item as RawPowerShellDrive, systemLetter);
    if (info) drives.push(info);
  }
  return drives.sort((first, second) => first.letter.localeCompare(second.letter));
}

export class WindowsDriveEnumerator implements DriveEnumerator {
  private readonly _systemDrive: string | undefined;

  constructor(systemDrive: string | undefined = process.env.SystemDrive) {
    this._systemDrive = systemDrive;
  }

  async listDrives(): Promise<LocalDriveInfo[]> {
    if (process.platform !== 'win32') return [];
    const script = [
      'Get-CimInstance Win32_LogicalDisk',
      '| Select-Object DeviceID,VolumeName,Size,FreeSpace,DriveType',
      '| ConvertTo-Json -Compress',
    ].join(' ');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: 10_000, windowsHide: true },
      );
      return parseDriveListJson(stdout, this._systemDrive);
    } catch {
      return [];
    }
  }
}

export function createDefaultDriveEnumerator(): DriveEnumerator {
  return new WindowsDriveEnumerator();
}
