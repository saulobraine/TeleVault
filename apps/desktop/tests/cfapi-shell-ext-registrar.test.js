'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ShellExtRegistrar, SHELL_EXT_CLSIDS } = require('../src/cfapi/shell-ext-registrar');

function createFakeRegistry() {
  const strings = new Map();
  const dwords = new Map();
  const deleted = [];
  return {
    strings,
    dwords,
    deleted,
    setString: async (key, name, value) => {
      strings.set(`${key}::${name}`, value);
    },
    setDword: async (key, name, value) => {
      dwords.set(`${key}::${name}`, value);
    },
    deleteTree: async (key) => {
      deleted.push(key);
    },
  };
}

test('ShellExtRegistrar.register writes CLSIDs, ContextMenuHandlers, and SyncRootManager entries', async () => {
  const reg = createFakeRegistry();
  const registrar = new ShellExtRegistrar(reg);

  await registrar.register({
    dllPath: 'C:\\Program Files\\TeleVault\\televault_shellext.dll',
    syncRootId: 'TeleVault!admin!default',
    enableOverlays: true,
  });

  assert.equal(
    reg.strings.get(`HKCU\\Software\\Classes\\CLSID\\${SHELL_EXT_CLSIDS.contextMenu}\\InProcServer32::`),
    'C:\\Program Files\\TeleVault\\televault_shellext.dll',
  );
  assert.equal(
    reg.strings.get(`HKCU\\Software\\Classes\\CLSID\\${SHELL_EXT_CLSIDS.contextMenu}\\InProcServer32::ThreadingModel`),
    'Apartment',
  );
  assert.equal(
    reg.strings.get('HKCU\\Software\\Classes\\*\\shellex\\ContextMenuHandlers\\TeleVault::'),
    SHELL_EXT_CLSIDS.contextMenu,
  );
  assert.equal(
    reg.strings.get('HKCU\\Software\\Classes\\Directory\\shellex\\ContextMenuHandlers\\TeleVault::'),
    SHELL_EXT_CLSIDS.contextMenu,
  );
  assert.equal(
    reg.strings.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\ShellIconOverlayIdentifiers\\  TeleVaultSynced::'),
    SHELL_EXT_CLSIDS.overlaySynced,
  );
  assert.equal(
    reg.strings.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\TeleVault!admin!default\\ThumbnailProvider::'),
    SHELL_EXT_CLSIDS.thumbnailProvider,
  );
  assert.equal(
    reg.strings.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\TeleVault!admin!default\\CustomStateHandler::'),
    SHELL_EXT_CLSIDS.customStateProvider,
  );
});

test('ShellExtRegistrar.unregister removes HKCU keys', async () => {
  const reg = createFakeRegistry();
  const registrar = new ShellExtRegistrar(reg);

  await registrar.unregister({ syncRootId: 'TeleVault!admin!default' });
  assert.ok(reg.deleted.includes(`HKCU\\Software\\Classes\\CLSID\\${SHELL_EXT_CLSIDS.contextMenu}`));
  assert.ok(reg.deleted.includes('HKCU\\Software\\Classes\\*\\shellex\\ContextMenuHandlers\\TeleVault'));
  assert.ok(reg.deleted.includes('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\SyncRootManager\\TeleVault!admin!default\\ThumbnailProvider'));
});
