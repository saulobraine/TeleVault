'use strict';
// Manages auto-start registration on Windows (registry) and Linux (XDG autostart .desktop file).

import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as brand from '../brand';

const REG_VALUE_NAME = brand.appId; // 'com.televault.app' — stable across versions
const DESKTOP_ENTRY_NAME = 'televault.desktop';

export class AutoStartService {
  private readonly _linuxAutostartDir: string;
  private readonly _desktopFilePath: string;
  private readonly _log: (line: string) => void;

  constructor(log?: (line: string) => void) {
    this._linuxAutostartDir = path.join(app.getPath('home'), '.config', 'autostart');
    this._desktopFilePath = path.join(this._linuxAutostartDir, DESKTOP_ENTRY_NAME);
    this._log = log ?? (() => undefined);
  }

  getState(): { enabled: boolean; error?: string } {
    if (process.platform === 'win32') {
      return this._getWin32State();
    }
    if (process.platform === 'linux') {
      return this._getLinuxState();
    }
    return { enabled: false, error: 'Plataforma não suportada para auto-início.' };
  }

  apply(enabled: boolean): { ok: boolean; error?: string } {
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

  private _getWin32State(): { enabled: boolean; error?: string } {
    try {
      const { execSync } = require('child_process');
      const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`;
      const output = execSync(`reg query "${key}" /v "${REG_VALUE_NAME}"`, { encoding: 'utf8', windowsHide: true });
      return { enabled: output.includes(REG_VALUE_NAME) };
    } catch {
      return { enabled: false };
    }
  }

  private _applyWin32(enabled: boolean): { ok: boolean; error?: string } {
    try {
      const { execSync } = require('child_process');
      const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`;
      if (enabled) {
        const exePath = process.execPath.replace(/\\/g, '\\\\');
        execSync(`reg add "${key}" /v "${REG_VALUE_NAME}" /t REG_SZ /d "${exePath} --oculto" /f`, { windowsHide: true });
        return { ok: true };
      }
      execSync(`reg delete "${key}" /v "${REG_VALUE_NAME}" /f`, { windowsHide: true });
      return { ok: true };
    } catch (err) {
      this._log('autoStart Win32: ' + String(err));
      return { ok: false, error: 'Não foi possível atualizar o auto-início.' };
    }
  }

  private _getLinuxState(): { enabled: boolean; error?: string } {
    try {
      return { enabled: fs.existsSync(this._desktopFilePath) };
    } catch {
      return { enabled: false };
    }
  }

  private _applyLinux(enabled: boolean): { ok: boolean; error?: string } {
    try {
      if (enabled) {
        fs.mkdirSync(this._linuxAutostartDir, { recursive: true });
        const exePath = process.execPath;
        const content = `[Desktop Entry]
Type=Application
Name=${brand.appName}
Exec=${exePath} --oculto
Icon=televault
Comment=Iniciar ${brand.appName} automaticamente no login
X-GNOME-Autostart-enabled=true
`;
        fs.writeFileSync(this._desktopFilePath, content, 'utf8');
        return { ok: true };
      }
      if (fs.existsSync(this._desktopFilePath)) {
        fs.unlinkSync(this._desktopFilePath);
      }
      return { ok: true };
    } catch (err) {
      this._log('autoStart Linux: ' + String(err));
      return { ok: false, error: 'Não foi possível atualizar o auto-início.' };
    }
  }
}
