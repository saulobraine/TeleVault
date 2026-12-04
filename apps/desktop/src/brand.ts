'use strict';

const packageManifest = require('../package.json') as {
  version: string;
  name?: string;
  build?: { publish?: unknown };
};

/**
 * Centralized whitelabel brand configuration loaded from package metadata.
 */
export interface BrandConfig {
  appName: string;
  appSlug: string;
  appId: string;
  appVersion: string;
  tagline: string;
  description: string;

  channelTitle: string;
  channelMark: string;
  channelAbout: string;

  folderChannelMark: string;
  folderChannelAbout: string;

  indexFileName: string;
  encryptedIndexFileName: string;
  localIndexFileName: string;
  baseIndexFileName: string;
  dataFolderName: string;

  volumeLabel: string;
  fsName: string;
  deviceModel: string;
  rootDisplayName: string;

  envPrefix: string;
  legacyEnvPrefix: string;
}

class BrandConfigFactory {
  private constructor() {}

  static create(): BrandConfig {
    return createBrandConfig();
  }
}

function createBrandConfig(): BrandConfig {
  const config: BrandConfig = {
    appName: 'TeleVault',
    appSlug: 'televault',
    appId: 'com.televault.app',
    appVersion: packageManifest.version,
    tagline: 'Cofre criptografado no Telegram',
    description: 'Unidade de disco ilimitada e criptografada via Telegram no Windows',

    channelTitle: 'TeleVault Storage',
    channelMark: '#televault-v1',
    channelAbout: 'Armazenamento criptografado da unidade TeleVault. Não apague as mensagens daqui.',

    folderChannelMark: '#televault-folder',
    folderChannelAbout: 'Pasta da unidade TeleVault. O que você enviar aqui aparece na pasta do computador.',

    indexFileName: 'televault-index.json',
    encryptedIndexFileName: 'televault-index.bin',
    localIndexFileName: 'indice.json',
    baseIndexFileName: 'indice-base.json',
    dataFolderName: 'TeleVault-dados',

    volumeLabel: 'TeleVault',
    fsName: 'TeleVault',
    deviceModel: 'TeleVault',
    rootDisplayName: 'TeleVault',

    envPrefix: 'TELEVAULT',
    legacyEnvPrefix: 'TELEDISCO',
  };

  Object.defineProperty(config, 'BrandConfig', { value: BrandConfigFactory, enumerable: false });
  return Object.freeze(config);
}

const brandConfig = createBrandConfig();

// CommonJS interop: `require('./brand')` must yield the frozen config itself with
// `BrandConfig` attached, not a module namespace wrapping the fields.
// ponytail: assignment cast instead of a hand-rolled CJS namespace.
module.exports = brandConfig as typeof brandConfig & { default: typeof brandConfig; };
export default brandConfig;
export { brandConfig as brand };

// Named re-exports so `require('./brand').<prop>` (CJS namespace) resolves each field.
export const appName = brandConfig.appName;
export const appSlug = brandConfig.appSlug;
export const appId = brandConfig.appId;
export const appVersion = brandConfig.appVersion;
export const tagline = brandConfig.tagline;
export const description = brandConfig.description;
export const channelTitle = brandConfig.channelTitle;
export const channelMark = brandConfig.channelMark;
export const channelAbout = brandConfig.channelAbout;
export const folderChannelMark = brandConfig.folderChannelMark;
export const folderChannelAbout = brandConfig.folderChannelAbout;
export const indexFileName = brandConfig.indexFileName;
export const encryptedIndexFileName = brandConfig.encryptedIndexFileName;
export const localIndexFileName = brandConfig.localIndexFileName;
export const baseIndexFileName = brandConfig.baseIndexFileName;
export const dataFolderName = brandConfig.dataFolderName;
export const volumeLabel = brandConfig.volumeLabel;
export const fsName = brandConfig.fsName;
export const deviceModel = brandConfig.deviceModel;
export const rootDisplayName = brandConfig.rootDisplayName;
export const envPrefix = brandConfig.envPrefix;
export const legacyEnvPrefix = brandConfig.legacyEnvPrefix;