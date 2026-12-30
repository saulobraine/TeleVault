'use strict';
// Manages auto-start registration on Windows (registry) and Linux (XDG autostart .desktop file).

import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as util from 'util';
import * as brand from '../brand';

const REG_VALUE_NAME = brand.appId; // 'com.televault.app' — stable across versions
const DESKTOP_ENTRY_NAME = 'televault.desktop';
const REG_TIMEOUT_MS = 3000;

export interface AutoStartState {
  enabled: boolean;
  blockedByWindows?: boolean;
  error?: string;
}

type ExecFileFn = (
  file: string,
  args: string[],
  options?: { encoding?: BufferEncoding; windowsHide?: boolean; timeout?: number },
) => Promise<{ stdout: string | Buffer; stderr?: string | Buffer }>;

export class AutoStartService {
  private readonly _linuxAutostartDir: string;
  private readonly _desktopFilePath: string;
  private readonly _log: (line: string) => void;
  private readonly _execFile?: ExecFileFn;

  constructor(log?: (line: string) => void, execFileFn?: ExecFileFn) {
    this._linuxAutostartDir = path.join(app.getPath('home'), '.config', 'autostart');
    this._desktopFilePath = path.join(this._linuxAutostartDir, DESKTOP_ENTRY_NAME);
    this._log = log ?? (() => undefined);
    this._execFile = execFileFn;
  }

  private _getExecFile(): ExecFileFn {
    if (this._execFile) return this._execFile;
    const cp = require('node:child_process');
    const execFileAsync = util.promisify(cp.execFile) as ExecFileFn;
    return (file, args, opts) => execFileAsync(file, args, opts);
  }

  async getState(): Promise<AutoStartState> {
    if (process.platform === 'win32') {
      return this._getWin32State();
    }
    if (process.platform === 'linux') {
      return this._getLinuxState();
    }
    return { enabled: false, error: 'Plataforma não suportada para auto-início.' };
  }

  async apply(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    // Gate do contrato (era do wrapper IPC removido em 2026-12-11): so o
    // booleano true liga; qualquer outro valor desliga. Assinatura mantem
    // boolean, o runtime aceita o que o chamador passar (testes usam string).
    enabled = (enabled as unknown) === true;
    if (process.platform === 'win32') {
      return this._applyWin32(enabled);
    }
    if (process.platform === 'linux') {
      return this._applyLinux(enabled);
    }
    return { ok: false, error: 'Plataforma não suportada para auto-início.' };
  }

  private async _getWin32State(): Promise<AutoStartState> {
    const exec = this._getExecFile();
    let enabled = false;
    try {
      const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`;
      const { stdout } = await exec('reg.exe', ['query', key, '/v', REG_VALUE_NAME], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: REG_TIMEOUT_MS,
      });
      enabled = String(stdout).includes(REG_VALUE_NAME);
    } catch {
      enabled = false;
    }
    const blockedByWindows = enabled ? await this._isWin32StartupBlocked(exec) : false;
    return { enabled, blockedByWindows };
  }

  private async _isWin32StartupBlocked(exec: ExecFileFn): Promise<boolean> {
    try {
      const approvedKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run`;
      const { stdout } = await exec('reg.exe', ['query', approvedKey, '/v', REG_VALUE_NAME], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: REG_TIMEOUT_MS,
      });
      const match = /REG_BINARY\s+([0-9a-fA-F]+)/i.exec(String(stdout));
      if (!match) return false;
      const firstByte = parseInt(match[1].slice(0, 2), 16);
      // Windows StartupApproved uses 0x02 (even) for enabled and 0x03 (odd) for disabled by user/OS.
      return Number.isFinite(firstByte) && (firstByte & 1) === 1;
    } catch {
      return false;
    }
  }

  private async _applyWin32(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
      this._log('autoStart Win32: ignorado no build portable (PORTABLE_EXECUTABLE_DIR definido).');
      return { ok: false, error: 'Auto-início não é gravado no Registro em build portable.' };
    }
    const exec = this._getExecFile();
    try {
      const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`;
      if (enabled) {
        const exePath = process.execPath;
        await exec(
          'reg.exe',
          ['add', key, '/v', REG_VALUE_NAME, '/t', 'REG_SZ', '/d', `"${exePath}" --oculto`, '/f'],
          { windowsHide: true, timeout: REG_TIMEOUT_MS },
        );
        return { ok: true };
      }
      await exec('reg.exe', ['delete', key, '/v', REG_VALUE_NAME, '/f'], {
        windowsHide: true,
        timeout: REG_TIMEOUT_MS,
      });
      return { ok: true };
    } catch (err) {
      this._log('autoStart Win32: ' + String(err));
      return { ok: false, error: 'Não foi possível atualizar o auto-início.' };
    }
  }

  private async _getLinuxState(): Promise<{ enabled: boolean; error?: string }> {
    try {
      await fs.promises.access(this._desktopFilePath);
      return { enabled: true };
    } catch {
      return { enabled: false };
    }
  }

  private async _applyLinux(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    try {
      if (enabled) {
        await fs.promises.mkdir(this._linuxAutostartDir, { recursive: true });
        const exePath = process.execPath;
        const content = `[Desktop Entry]
Type=Application
Name=${brand.appName}
Exec=${exePath} --oculto
Icon=televault
Comment=Iniciar ${brand.appName} automaticamente no login
X-GNOME-Autostart-enabled=true
`;
        await fs.promises.writeFile(this._desktopFilePath, content, 'utf8');
        return { ok: true };
      }
      try {
        await fs.promises.unlink(this._desktopFilePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      return { ok: true };
    } catch (err) {
      this._log('autoStart Linux: ' + String(err));
      return { ok: false, error: 'Não foi possível atualizar o auto-início.' };
    }
  }
}
