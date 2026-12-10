'use strict';
// CLI-side bridge to the Electron read-only profile helper. Resolves the installed
// canonical profile directory, spawns the helper in --profile-read-only mode, and
// parses the JSON result. Never reads secrets itself; never boots Engine. Pure Node.

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as brand from '../src/brand';
import type { IndexJson } from '../src/index-store';

export interface InstalledProfileCreds {
  readonly apiId: number;
  readonly apiHash: string;
  readonly session: string;
  readonly channel: { id: string | number; hash: string | number };
  readonly masterKey: Buffer;
  readonly syncRootPath: string;
  /** Perfil: transfers simultaneas bruto do payload; clamp fica no factory headless. */
  readonly transfersSimultaneas?: unknown;
  readonly baseIndex: IndexJson | null;
  readonly localIndex: IndexJson | null;
  readonly dataDir: string;
}

export type InstalledProfileResult =
  | { readonly ok: true; readonly creds: InstalledProfileCreds }
  | { readonly ok: false; readonly reason: string };

/** Installed data dir: portable override else `<userData>/dados`, resolved read-only. */
export function resolveInstalledDataDir(
  userDataDir: string | undefined,
  portableDir: string | undefined = process.env.PORTABLE_EXECUTABLE_DIR,
): string | null {
  if (portableDir) return path.join(portableDir, brand.dataFolderName);
  if (!userDataDir) return null;
  return path.join(userDataDir, brand.dataFolderName);
}

/**
 * Default userData root for an installed Electron app on this platform, without booting
 * Electron. Electron derives it from the product name; we mirror that layout so the CLI
 * can find the real installed profile. Tests pass an explicit dir instead.
 */
export function defaultUserDataDir(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') {
    const appData = process.env.APPDATA;
    return appData ? path.join(appData, brand.appName) : null;
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', brand.appName);
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, brand.appName);
}

/**
 * Hard stdout bound for one helper run. The producer bounds each index file at
 * 64 MiB, so a legitimate payload (base + local + credentials) fits under
 * 128 MiB plus overhead; anything larger is truncated or abusive, never parsed.
 */
export const PROFILE_HELPER_MAX_STDOUT_BYTES = 128 * 1024 * 1024 + 1024 * 1024;

export interface SpawnProfileReaderDeps {
  /** Path to the Electron executable used to run the helper. */
  readonly electronBinary: string;
  /** App entry file (main.js) to launch in --profile-read-only mode. */
  readonly appEntry: string;
  readonly sourceProfile: string;
  readonly timeoutMs?: number;
  /** Injectable runner for tests; defaults to child_process.spawn. */
  readonly run?: (args: { binary: string; appEntry: string; sourceProfile: string; timeoutMs: number }) => Promise<{ code: number | null; stdout: string; stderr: string; oversized?: boolean }>;
}

function spawnOnce(args: { binary: string; appEntry: string; sourceProfile: string; timeoutMs: number }): Promise<{ code: number | null; stdout: string; stderr: string; oversized?: boolean }> {
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let oversized = false;
    let stderr = '';
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      const stdout = oversized ? '' : Buffer.concat(stdoutChunks).toString('utf8');
      resolve(oversized ? { code, stdout, stderr, oversized: true } : { code, stdout, stderr });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(args.binary, [args.appEntry, '--profile-read-only'], {
        env: { ...process.env, TELEVAULT_PROFILE_READ_SOURCE: args.sourceProfile },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish(null);
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > PROFILE_HELPER_MAX_STDOUT_BYTES) {
        // Over the hard bound: stop collecting and end the run instead of
        // silently slicing bytes out of the middle of the JSON line.
        oversized = true;
        try { child.kill(); } catch { /* already gone */ }
        finish(null);
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString().slice(0, 64 * 1024); });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(typeof code === 'number' ? code : null));
    const timer = setTimeout(() => { try { child.kill(); } catch { /* timeout stays null */ } finish(null); }, Math.max(1, args.timeoutMs));
    timer.unref?.();
  });
}

/** Spawns the helper and parses its single-line JSON outcome into typed creds. */
export async function readInstalledProfileViaHelper(deps: SpawnProfileReaderDeps): Promise<InstalledProfileResult> {
  const run = deps.run ?? spawnOnce;
  let result: { code: number | null; stdout: string; stderr: string; oversized?: boolean };
  try {
    result = await run({ binary: deps.electronBinary, appEntry: deps.appEntry, sourceProfile: deps.sourceProfile, timeoutMs: deps.timeoutMs ?? 60_000 });
  } catch {
    return { ok: false, reason: 'profile-helper-spawn-failed' };
  }
  if (result.oversized || Buffer.byteLength(result.stdout, 'utf8') > PROFILE_HELPER_MAX_STDOUT_BYTES) {
    return { ok: false, reason: 'profile-helper-too-large' };
  }
  if (result.code !== 0) return { ok: false, reason: 'profile-helper-failed' };
  const line = result.stdout.split('\n').map((item) => item.trim()).filter(Boolean).pop();
  if (!line) return { ok: false, reason: 'profile-helper-empty' };
  let parsed: { ok?: boolean; reason?: string; payload?: Record<string, unknown> };
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'profile-helper-bad-json' };
  }
  if (!parsed.ok || !parsed.payload) return { ok: false, reason: parsed.reason || 'profile-helper-blocked' };
  const payload = parsed.payload;
  const masterKey = Buffer.from(String(payload.masterKeyBase64 || ''), 'base64');
  if (!Number.isSafeInteger(payload.apiId) || !payload.apiHash || !payload.session || !payload.channel
    || masterKey.length !== 32) {
    masterKey.fill(0);
    return { ok: false, reason: 'profile-helper-incomplete' };
  }
  return {
    ok: true,
    creds: {
      apiId: Number(payload.apiId),
      apiHash: String(payload.apiHash),
      session: String(payload.session),
      channel: payload.channel as { id: string | number; hash: string | number },
      masterKey,
      syncRootPath: typeof payload.syncRootPath === 'string' ? payload.syncRootPath : '',
      transfersSimultaneas: payload.transfersSimultaneas,
      baseIndex: (payload.baseIndex as IndexJson | null) ?? null,
      localIndex: (payload.localIndex as IndexJson | null) ?? null,
      dataDir: deps.sourceProfile,
    },
  };
}

/** True when the app entry file exists (packaged or dev layout). */
export function resolveAppEntry(baseDir: string): string | null {
  const candidate = path.join(baseDir, 'main.js');
  return fs.existsSync(candidate) ? candidate : null;
}
