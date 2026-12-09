// TypeScript (Node.js), build/afterPack.ts, electron-builder hook, Windows x64 + Linux
'use strict';

import fs = require('fs');
import path = require('path');
import type { AfterPackContext } from 'electron-builder';

const REQUIRED_WIN32_RESOURCES = [
  ['resources', 'vendor', 'televault-cfapi', 'bin', 'televault-cfapi.exe'],
  ['resources', 'vendor', 'televault-shellext', 'bin', 'televault_shellext.dll'],
  ['resources', 'vendor', 'televault-safe-open', 'televault-safe-open-helper.exe'],
  ['resources', 'assets', 'icon.ico'],
] as const;

/**
 * Verifies that required Windows native binaries and icon assets exist in the packed directory.
 */
function verifyPackedResources(appOutDir: string, platform: string): void {
  if (platform !== 'win32') {
    return;
  }
  for (const segments of REQUIRED_WIN32_RESOURCES) {
    const candidate = path.join(appOutDir, ...segments);
    if (!fs.existsSync(candidate)) {
      throw new Error(`Recurso obrigatório ausente no pacote Windows: ${candidate}`);
    }
  }
}

function resolveExecutableName(packager: AfterPackContext['packager'], platform: string): string | null {
  if (platform === 'win32') {
    return `${packager.appInfo.productFilename}.exe`;
  }
  if (platform === 'linux') {
    return packager.appInfo.linuxPackageName;
  }
  return null;
}

/**
 * Aplica hardening nos Electron Fuses do binário empacotado após o pack.
 * Windows: aplica no ${productFilename}.exe
 * Linux: aplica no binário ELF (appInfo.linuxPackageName)
 */
async function afterPack(context: AfterPackContext): Promise<void> {
  const { appOutDir, packager, electronPlatformName } = context;

  verifyPackedResources(appOutDir, electronPlatformName);

  const exeName = resolveExecutableName(packager, electronPlatformName);
  if (exeName === null) {
    return;
  }

  const exePath = path.join(appOutDir, exeName);
  if (!fs.existsSync(exePath)) {
    throw new Error(`Executável não encontrado para aplicar fuses: ${exePath}`);
  }

  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');

  await flipFuses(exePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });

  console.log(`[afterPack] Electron Fuses aplicados em: ${exePath}`);
}

const hook = afterPack as typeof afterPack & {
  default?: typeof afterPack;
  verifyPackedResources?: typeof verifyPackedResources;
};
hook.default = afterPack;
hook.verifyPackedResources = verifyPackedResources;
export = hook;
