'use strict';
// Fallback mount through the native Windows WebClient (net use).
import { runCommand } from './win-process';
import type { MounterHost, MountResult } from './types';

export async function mountNetUse(
  host: MounterHost,
  { letter, port, token }: { letter: string; port: number; token?: string }
): Promise<MountResult> {
  if (process.platform !== 'win32') {
    throw new Error('net use fallback is only available on Windows');
  }
  await runCommand('sc', ['start', 'WebClient']);
  const url = token ? `http://127.0.0.1:${port}/${token}/` : `http://127.0.0.1:${port}/`;
  const res = await runCommand('net', ['use', `${letter}:`, url, '/persistent:no']);
  const safeOut = token ? res.out.split(token).join('***') : res.out;
  if (!res.ok) throw new Error('Falha no modo nativo (net use): ' + safeOut.trim() + '\nInstale o WinFsp (winfsp.dev) para o modo completo.');
  host.mode = 'netuse';
  host.letter = letter;
  host.mountPath = `${letter}:\\`;
  return { mode: 'netuse', letter, mountPath: `${letter}:\\` };
}