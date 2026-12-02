// JavaScript (Node.js), build/afterPack.js, electron-builder hook, Windows x64
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Aplica hardening nos Electron Fuses do binário empacotado após o pack.
 * @param {import('electron-builder').AfterPackContext} context
 */
async function afterPack(context) {
  const { appOutDir, packager, electronPlatformName } = context;
  const extByPlatform = {
    win32: '.exe',
    darwin: '.app',
    mas: '.app',
    linux: '',
  };
  const ext = extByPlatform[electronPlatformName] ?? '';
  const exeName = `${packager.appInfo.productFilename}${ext}`;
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

module.exports = afterPack;
module.exports.default = afterPack;
