'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { configureElectronUserData, isCloudFilesReparseTag } = require('../src/main/electron-user-data');

function fakeApp(userDataPath) {
  return {
    current: userDataPath,
    setCalls: [],
    getPath(name) {
      assert.equal(name, 'userData');
      return this.current;
    },
    setPath(name, value) {
      assert.equal(name, 'userData');
      this.setCalls.push(value);
      this.current = value;
    },
  };
}

test('Cloud Files userData is redirected before Electron creates its singleton lock', { skip: process.platform !== 'win32' }, () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const created = [];
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: (candidate) => candidate === 'C:/Users/admin/AppData/Roaming/televault',
    ensureDirectory: (candidate) => created.push(candidate),
  });

  assert.deepEqual(result, {
    originalPath: 'C:/Users/admin/AppData/Roaming/televault',
    activePath: path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile'),
    redirected: true,
  });
  const fallbackPath = path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile');
  assert.deepEqual(app.setCalls, [fallbackPath]);
  assert.deepEqual(created, [fallbackPath]);
});

test('ordinary Electron userData is left unchanged', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: () => false,
    ensureDirectory: () => assert.fail('should not create a fallback profile'),
  });

  assert.deepEqual(result, {
    originalPath: 'C:/Users/admin/AppData/Roaming/televault',
    activePath: 'C:/Users/admin/AppData/Roaming/televault',
    redirected: false,
  });
  assert.deepEqual(app.setCalls, []);
});

test('Windows Cloud Files tags are recognized without matching unrelated reparse tags', () => {
  assert.equal(isCloudFilesReparseTag(0x9000101a), true);
  assert.equal(isCloudFilesReparseTag(0x9000001a), true);
  assert.equal(isCloudFilesReparseTag(0xa000000c), false);
});

test('missing LOCALAPPDATA leaves the existing profile unchanged', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: undefined,
    isCloudFilesPath: () => true,
    ensureDirectory: () => assert.fail('should not create a fallback profile'),
  });

  assert.equal(result.redirected, false);
  assert.equal(result.activePath, 'C:/Users/admin/AppData/Roaming/televault');
  assert.deepEqual(app.setCalls, []);
});

test('non-Windows platforms do not inspect or redirect userData', () => {
  const app = fakeApp('/home/test/.config/televault');
  const result = configureElectronUserData({
    app,
    platform: 'linux',
    localAppData: undefined,
    isCloudFilesPath: () => assert.fail('Cloud Files is Windows-specific'),
    ensureDirectory: () => assert.fail('should not create a fallback profile'),
  });

  assert.equal(result.redirected, false);
  assert.equal(result.activePath, '/home/test/.config/televault');
  assert.deepEqual(app.setCalls, []);
});
