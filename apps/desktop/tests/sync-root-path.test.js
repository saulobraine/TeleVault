'use strict';
// Regression: a SyncRoot at a drive root is invisible to
// StorageProviderSyncRootManager. C:\TeleVault registered "successfully" and
// never appeared in GetCurrentSyncRoots, while the installer's
// %APPDATA%\TeleVault works.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { isValidSyncRoot } = require(path.join(ROOT, 'src/main/application-bootstrap.js'));
const { defaultSyncRootPath } = require(path.join(ROOT, 'src/main/cfapi-runtime.js'));
const brand = require(path.join(ROOT, 'src/brand.js'));

const BS = String.fromCharCode(92);
const join = (...parts) => parts.join(BS);

test('rejects a folder directly under a drive root', { skip: process.platform !== 'win32' }, () => {
  assert.equal(isValidSyncRoot(join('C:', 'TeleVault')), false);
  assert.equal(isValidSyncRoot(join('D:', 'QualquerCoisa')), false);
});

test('accepts the nested path the installer registers', () => {
  const appdata = join('C:', 'Users', 'admin', 'AppData', 'Roaming', 'TeleVault', 'SyncRoot');
  assert.equal(isValidSyncRoot(appdata), true);
});

test('rejects the app data folder itself', { skip: process.platform !== 'win32' }, () => {
  // On NTFS this is the same directory as the lowercase APPDATA\televault,
  // which holds dados/ and logs/. Registering it made the watcher tail the
  // app's own log.
  const appFolder = join(process.env.APPDATA || join('C:', 'Users', 'admin', 'AppData', 'Roaming'), 'televault');
  assert.equal(isValidSyncRoot(appFolder), false);
});

test('rejects system directories', { skip: process.platform !== 'win32' }, () => {
  assert.equal(isValidSyncRoot(join('C:', 'Windows', 'Temp', 'Sync')), false);
  assert.equal(isValidSyncRoot(join('C:', 'Program Files', 'Sync')), false);
  assert.equal(isValidSyncRoot(join('C:', 'Program Files (x86)', 'Sync')), false);
  assert.equal(isValidSyncRoot(join('C:', 'Program Files (x86)', 'TeleVault', 'SyncRoot')), false);
  assert.equal(isValidSyncRoot(join('C:', 'ProgramData', 'Sync')), false);
});

test('rejects empty and non-string values', () => {
  assert.equal(isValidSyncRoot(''), false);
  assert.equal(isValidSyncRoot('   '), false);
  assert.equal(isValidSyncRoot(null), false);
  assert.equal(isValidSyncRoot(undefined), false);
  assert.equal(isValidSyncRoot(42), false);
});

test('accepts a user-chosen folder as long as it is deep enough', () => {
  const home = join('C:', 'Users', 'admin', 'TeleVault');
  assert.equal(isValidSyncRoot(home), true, 'a user may keep the SyncRoot in their profile');
});

test('defaultSyncRootPath returns USERPROFILE\\TeleVault on fresh install', () => {
  const homeDir = join('C:', 'Users', 'alice');
  const appData = join('C:', 'Users', 'alice', 'AppData', 'Roaming');

  const resolved = defaultSyncRootPath({
    homedir: () => homeDir,
    appData,
    existsSync: () => false,
    readdirSync: () => [],
  });

  assert.equal(resolved, path.join(homeDir, brand.rootDisplayName));
  assert.equal(isValidSyncRoot(resolved), true);
});

test('defaultSyncRootPath returns USERPROFILE\\TeleVault when legacy SyncRoot exists but is empty', () => {
  const homeDir = join('C:', 'Users', 'alice');
  const appData = join('C:', 'Users', 'alice', 'AppData', 'Roaming');
  const legacy = path.join(appData, brand.rootDisplayName, 'SyncRoot');

  const resolved = defaultSyncRootPath({
    homedir: () => homeDir,
    appData,
    existsSync: (target) => target === legacy,
    readdirSync: () => [],
  });

  assert.equal(resolved, path.join(homeDir, brand.rootDisplayName));
});

test('defaultSyncRootPath preserves legacy APPDATA\\TeleVault\\SyncRoot when it already has content', () => {
  const homeDir = join('C:', 'Users', 'alice');
  const appData = join('C:', 'Users', 'alice', 'AppData', 'Roaming');
  const legacy = path.join(appData, brand.rootDisplayName, 'SyncRoot');

  const resolved = defaultSyncRootPath({
    homedir: () => homeDir,
    appData,
    existsSync: (target) => target === legacy,
    readdirSync: (target) => (target === legacy ? ['documento.pdf'] : []),
  });

  assert.equal(resolved, legacy);
  assert.equal(isValidSyncRoot(resolved), true);
});

test('defaultSyncRootPath falls back to USERPROFILE\\TeleVault when reading legacy dir fails', () => {
  const homeDir = join('C:', 'Users', 'alice');
  const appData = join('C:', 'Users', 'alice', 'AppData', 'Roaming');

  const resolved = defaultSyncRootPath({
    homedir: () => homeDir,
    appData,
    existsSync: () => true,
    readdirSync: () => { throw new Error('EPERM'); },
  });

  assert.equal(resolved, path.join(homeDir, brand.rootDisplayName));
});
