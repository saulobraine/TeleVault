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

const REQUIRED_LINUX_RESOURCES = [
  ['resources', 'vendor', 'televault-cfapi', 'bin', 'televault-cfapi'],
  ['resources', 'vendor', 'televault-safe-open', 'televault-safe-open-helper'],
] as const;

// Vendor blobs de terceiros embarcados no pacote Windows. Existencia e
// tamanho minimo sao verificados aqui (fail-closed no pack); execucao
// trivial (smoke) fica em scripts/smoke-native-bins.js no CI/release.
// NOTA P1-4: nenhum destes binarios e assinado por nos — code-signing
// segue fora de escopo ate ordem expressa (nao inventar contrato).
const REQUIRED_VENDOR_BLOBS = [
  { segments: ['resources', 'vendor', 'rclone.exe'], minBytes: 1_000_000 },
  { segments: ['resources', 'vendor', 'winfsp.msi'], minBytes: 100_000 },
] as const;

/**
 * Verifies that required native binaries and icon assets exist in the packed directory.
 * win32 and linux have gates (bare names on linux); other platforms return silently.
 */
function verifyPackedResources(appOutDir: string, platform: string): void {
  const required = platform === 'win32'
    ? REQUIRED_WIN32_RESOURCES
    : platform === 'linux'
      ? REQUIRED_LINUX_RESOURCES
      : null;
  if (required === null) {
    return;
  }
  const platformLabel = platform === 'win32' ? 'Windows' : 'Linux';
  for (const segments of required) {
    const candidate = path.join(appOutDir, ...segments);
    if (!fs.existsSync(candidate)) {
      throw new Error(`Recurso obrigatório ausente no pacote ${platformLabel}: ${candidate}`);
    }
  }
  if (platform === 'win32') {
    for (const blob of REQUIRED_VENDOR_BLOBS) {
      const candidate = path.join(appOutDir, ...blob.segments);
      if (!fs.existsSync(candidate)) {
        throw new Error(`Blob vendor ausente no pacote Windows: ${candidate}`);
      }
      if (fs.statSync(candidate).size < blob.minBytes) {
        throw new Error(`Blob vendor truncado no pacote Windows: ${candidate}`);
      }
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
