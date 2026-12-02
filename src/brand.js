'use strict';

const pkg = require('../package.json');

/**
 * Identidade centralizada (100% whitelabel).
 * Altere apenas este arquivo para personalizar nome, IDs, canais e rótulos do aplicativo.
 */
const brand = Object.freeze({
  appName: 'TeleVault',
  appSlug: 'televault',
  appId: 'com.televault.app',
  appVersion: pkg.version,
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
});

module.exports = brand;
