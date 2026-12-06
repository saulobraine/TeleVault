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

const BS = String.fromCharCode(92);
const join = (...parts) => parts.join(BS);

test('rejects a folder directly under a drive root', () => {
  assert.equal(isValidSyncRoot(join('C:', 'TeleVault')), false);
  assert.equal(isValidSyncRoot(join('D:', 'QualquerCoisa')), false);
});

test('accepts the nested path the installer registers', () => {
  const appdata = join('C:', 'Users', 'admin', 'AppData', 'Roaming', 'TeleVault', 'SyncRoot');
  assert.equal(isValidSyncRoot(appdata), true);
});

test('rejects the app data folder itself', () => {
  // On NTFS this is the same directory as the lowercase APPDATA\televault,
  // which holds dados/ and logs/. Registering it made the watcher tail the
  // app's own log.
  const appFolder = join(process.env.APPDATA || join('C:', 'Users', 'admin', 'AppData', 'Roaming'), 'televault');
  assert.equal(isValidSyncRoot(appFolder), false);
});

test('rejects system directories', () => {
  assert.equal(isValidSyncRoot(join('C:', 'Windows', 'Temp', 'Sync')), false);
  assert.equal(isValidSyncRoot(join('C:', 'Program Files', 'Sync')), false);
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
