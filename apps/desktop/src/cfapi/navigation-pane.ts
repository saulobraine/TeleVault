'use strict';

import crypto = require('node:crypto');
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const TELEVAULT_NAMESPACE_SEED = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
const SHELL_INSTANCE_CLSID = '{0E5AAE11-A475-4c5b-AB00-C66DE400274E}';

export interface RegistryBackend {
  setString(key: string, name: string, value: string): Promise<void>;
  setDword(key: string, name: string, value: number): Promise<void>;
  deleteTree(key: string): Promise<void>;
}

export interface NavigationPaneOptions {
  clsid: string;
  name: string;
  syncRootPath: string;
  iconPath: string;
}

export function deriveNamespaceClsid(seed: string): string {
  const hash = crypto.createHash('sha1').update(TELEVAULT_NAMESPACE_SEED).update(seed).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex').toUpperCase();
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}}`;
}

export class WinRegBackend implements RegistryBackend {
  async setString(key: string, name: string, value: string): Promise<void> {
    const args = ['add', key];
    if (name === '') {
      args.push('/ve');
    }
    if (name !== '') {
      args.push('/v', name);
    }
    args.push('/t', 'REG_SZ', '/d', value, '/f');
    await execFileAsync('reg.exe', args, { windowsHide: true });
  }

  async setDword(key: string, name: string, value: number): Promise<void> {
    const args = ['add', key, '/v', name, '/t', 'REG_DWORD', '/d', String(value >>> 0), '/f'];
    await execFileAsync('reg.exe', args, { windowsHide: true });
  }

  async deleteTree(key: string): Promise<void> {
    await execFileAsync('reg.exe', ['delete', key, '/f'], { windowsHide: true }).catch(() => undefined);
  }
}

export class NavigationPaneHelper {
  private readonly _reg: RegistryBackend;

  constructor(reg: RegistryBackend = new WinRegBackend()) {
    this._reg = reg;
  }

  async register(opts: NavigationPaneOptions): Promise<void> {
    const base = `HKCU\\Software\\Classes\\CLSID\\${opts.clsid}`;
    await this._reg.setString(base, '', opts.name);
    await this._reg.setDword(base, 'System.IsPinnedToNameSpaceTree', 1);
    await this._reg.setDword(base, 'SortOrderIndex', 0x42);
    await this._reg.setString(`${base}\\DefaultIcon`, '', `${opts.iconPath},0`);
    await this._reg.setString(`${base}\\InProcServer32`, '', '%SystemRoot%\\system32\\shell32.dll');
    await this._reg.setString(`${base}\\InProcServer32`, 'ThreadingModel', 'Apartment');
    await this._reg.setString(`${base}\\Instance`, 'CLSID', SHELL_INSTANCE_CLSID);
    await this._reg.setDword(`${base}\\Instance\\InitPropertyBag`, 'Attributes', 0x11);
    await this._reg.setString(`${base}\\Instance\\InitPropertyBag`, 'TargetFolderPath', opts.syncRootPath);
    await this._reg.setDword(`${base}\\ShellFolder`, 'FolderValueFlags', 0x28);
    await this._reg.setDword(`${base}\\ShellFolder`, 'Attributes', 0xF080004D);

    const desktopNs = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace\\${opts.clsid}`;
    await this._reg.setString(desktopNs, '', opts.name);

    const hideDesktop = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel';
    await this._reg.setDword(hideDesktop, opts.clsid, 1);
  }

  async unregister(clsid: string): Promise<void> {
    await this._reg.deleteTree(`HKCU\\Software\\Classes\\CLSID\\${clsid}`);
    await this._reg.deleteTree(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace\\${clsid}`);
    await this._reg.deleteTree(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel\\${clsid}`);
  }
}
