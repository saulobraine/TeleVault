'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { NavigationPaneHelper, deriveNamespaceClsid } = require('../src/cfapi/navigation-pane');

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
      for (const k of [...strings.keys()]) {
        if (k.startsWith(key)) strings.delete(k);
      }
      for (const k of [...dwords.keys()]) {
        if (k.startsWith(key)) dwords.delete(k);
      }
    },
  };
}

test('deriveNamespaceClsid is deterministic UUIDv5', () => {
  const a = deriveNamespaceClsid('C:\\Users\\admin\\TeleVault');
  const b = deriveNamespaceClsid('C:\\Users\\admin\\TeleVault');
  const c = deriveNamespaceClsid('D:\\Other\\TeleVault');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^\{[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\}$/i);
});

test('NavigationPaneHelper.register writes required Explorer CLSID keys and is idempotent', async () => {
  const reg = createFakeRegistry();
  const helper = new NavigationPaneHelper(reg);
  const clsid = deriveNamespaceClsid('C:\\Users\\admin\\TeleVault');

  const opts = {
    clsid,
    name: 'TeleVault',
    syncRootPath: 'C:\\Users\\admin\\TeleVault',
    iconPath: 'C:\\Program Files\\TeleVault\\icon.ico',
  };
  await helper.register(opts);
  await helper.register(opts);

  const base = `HKCU\\Software\\Classes\\CLSID\\${clsid}`;
  assert.equal(reg.strings.get(`${base}::`), 'TeleVault');
  assert.equal(reg.dwords.get(`${base}::System.IsPinnedToNameSpaceTree`), 1);
  assert.equal(reg.dwords.get(`${base}::SortOrderIndex`), 0x42);
  assert.equal(reg.strings.get(`${base}\\DefaultIcon::`), 'C:\\Program Files\\TeleVault\\icon.ico,0');
  assert.equal(reg.strings.get(`${base}\\InProcServer32::`), '%SystemRoot%\\system32\\shell32.dll');
  assert.equal(reg.strings.get(`${base}\\InProcServer32::ThreadingModel`), 'Apartment');
  assert.equal(reg.strings.get(`${base}\\Instance::CLSID`), '{0E5AAE11-A475-4c5b-AB00-C66DE400274E}');
  assert.equal(reg.dwords.get(`${base}\\Instance\\InitPropertyBag::Attributes`), 0x11);
  assert.equal(reg.strings.get(`${base}\\Instance\\InitPropertyBag::TargetFolderPath`), 'C:\\Users\\admin\\TeleVault');
  assert.equal(reg.dwords.get(`${base}\\ShellFolder::FolderValueFlags`), 0x28);
  assert.equal(reg.dwords.get(`${base}\\ShellFolder::Attributes`), 0xF080004D);
  assert.equal(reg.strings.get(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace\\${clsid}::`), 'TeleVault');
  assert.equal(reg.dwords.get(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel::${clsid}`), 1);
});

test('NavigationPaneHelper.unregister removes only the 3 Explorer registry entries', async () => {
  const reg = createFakeRegistry();
  const helper = new NavigationPaneHelper(reg);
  const clsid = deriveNamespaceClsid('C:\\Users\\admin\\TeleVault');

  await helper.register({
    clsid,
    name: 'TeleVault',
    syncRootPath: 'C:\\Users\\admin\\TeleVault',
    iconPath: 'C:\\Program Files\\TeleVault\\icon.ico',
  });
  await helper.unregister(clsid);

  assert.deepEqual(reg.deleted, [
    `HKCU\\Software\\Classes\\CLSID\\${clsid}`,
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace\\${clsid}`,
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel\\${clsid}`,
  ]);
});
