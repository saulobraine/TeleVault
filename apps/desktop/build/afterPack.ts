// TypeScript (Node.js), build/afterPack.ts, electron-builder hook, Windows x64 + Linux
'use strict';

import fs = require('fs');
import path = require('path');
import type { AfterPackContext } from 'electron-builder';

/**
 * Aplica hardening nos Electron Fuses do binário empacotado após o pack.
 * Windows: aplica no ${productFilename}.exe
 * Linux: aplica no binário ELF (appInfo.linuxPackageName)
 */
async function afterPack(context: AfterPackContext): Promise<void> {
  const { appOutDir, packager, electronPlatformName } = context;

  let exeName: string;
  if (electronPlatformName === 'win32') {
    exeName = `${packager.appInfo.productFilename}.exe`;
  } else if (electronPlatformName === 'linux') {
    // No Linux, o binário ELF usa linuxPackageName (nome sanitizado em lowercase)
    exeName = packager.appInfo.linuxPackageName;
  } else {
    // darwin/mas não usam fuses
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

const hook = afterPack as typeof afterPack & { default?: typeof afterPack };
hook.default = afterPack;
export = hook;
