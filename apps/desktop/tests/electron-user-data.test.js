'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { configureElectronUserData, isCloudFilesReparseTag, probeProfileFileSafety, probeCloudFilesAncestor } = require('../src/main/electron-user-data');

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

test('Cloud Files fallback profile selects a second local profile instead of reusing tagged source', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const created = [];
  const cloudPaths = new Set([
    'C:/Users/admin/AppData/Roaming/televault',
    path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile'),
  ]);
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: (candidate) => cloudPaths.has(candidate),
    ensureDirectory: (candidate) => created.push(candidate),
  });
  const tempFallback = path.win32.join(require('node:os').tmpdir(), 'televault', 'profile');
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, tempFallback);
  assert.deepEqual(created, [tempFallback]);
});

test('unknown Cloud Files probe fails closed and redirects to a verified local fallback', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: (candidate) => candidate === 'C:/Users/admin/AppData/Roaming/televault' ? null : false,
    ensureDirectory: () => {},
  });
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile'));
});

test('unknown probes for all fallback candidates fail startup rather than reuse possibly tagged source', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  assert.throws(() => configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: () => null,
    ensureDirectory: () => assert.fail('must not create an unverified profile'),
  }), /Nenhum perfil local comprovadamente seguro/);
  assert.deepEqual(app.setCalls, []);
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

test('fsutil profile probe is tri-state and errors/status ambiguity fail closed', () => {
  const cloud = probeProfileFileSafety('C:\\old\\config.json', 100, () => ({
    status: 0, stdout: 'Reparse Tag Value : 0x9000101a', stderr: '',
  }));
  const ordinary = probeProfileFileSafety('C:\\local\\config.json', 100, () => ({
    status: 1, stdout: '', stderr: 'Error 4390 (0x1126): The file or directory is not a reparse point.',
  }));
  const ambiguous = probeProfileFileSafety('C:\\unknown\\config.json', 100, () => ({
    status: 5, stdout: '', stderr: 'Access denied',
  }));
  const timedOut = probeProfileFileSafety('C:\\slow\\config.json', 100, () => ({
    status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
  }));
  assert.equal(cloud, process.platform === 'win32' ? 'cloud-files' : 'safe-local');
  assert.equal(ordinary, process.platform === 'win32' ? 'safe-local' : 'safe-local');
  assert.equal(ambiguous, process.platform === 'win32' ? 'unknown' : 'safe-local');
  assert.equal(timedOut, process.platform === 'win32' ? 'unknown' : 'safe-local');
});

test('absent fallback leaf inherits safety from existing local ancestors; CloudFiles/unknown ancestor fails closed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-profile-ancestor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const absent = path.join(root, 'not-yet-created', 'profile');
  assert.equal(probeCloudFilesAncestor(absent, { probe: () => 'safe-local' }), 'safe-local');
  assert.equal(probeCloudFilesAncestor(absent, {
    probe: (candidate) => candidate === root ? 'cloud-files' : 'safe-local',
  }), 'cloud-files');
  assert.equal(probeCloudFilesAncestor(absent, {
    probe: (candidate) => candidate === root ? 'unknown' : 'safe-local',
  }), 'unknown');
});

test('Windows Cloud Files tags are recognized without matching unrelated reparse tags', () => {
  assert.equal(isCloudFilesReparseTag(0x9000101a), true);
  assert.equal(isCloudFilesReparseTag(0x9000001a), true);
  assert.equal(isCloudFilesReparseTag(0xa000000c), false);
});

test('missing LOCALAPPDATA leaves a verified ordinary profile unchanged', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: '',
    isCloudFilesPath: () => false,
    ensureDirectory: () => assert.fail('ordinary profile should not need a fallback'),
  });

  assert.equal(result.redirected, false);
  assert.equal(result.activePath, 'C:/Users/admin/AppData/Roaming/televault');
  assert.deepEqual(app.setCalls, []);
});

test('missing LOCALAPPDATA still redirects a Cloud Files profile to verified temp fallback', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const created = [];
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: '',
    isCloudFilesPath: (candidate) => candidate === 'C:/Users/admin/AppData/Roaming/televault',
    ensureDirectory: (candidate) => created.push(candidate),
  });
  const tempFallback = path.win32.join(require('node:os').tmpdir(), 'televault', 'profile');
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, tempFallback);
  assert.deepEqual(created, [tempFallback]);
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
