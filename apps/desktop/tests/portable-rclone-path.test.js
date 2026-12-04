'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveRclonePath } = require('../src/main/application-bootstrap');

test('rclone resolver prefers extraResources in packaged and portable layouts', () => {
  const found = path.join('portable', 'resources', 'vendor', 'rclone.exe');
  const result = resolveRclonePath(
    path.join('portable', 'resources', 'app.asar'),
    'win32',
    path.join('portable', 'resources'),
    (candidate) => candidate === found,
  );
  assert.equal(result, found);
});

test('rclone resolver keeps development vendor path and PATH fallback', () => {
  const developmentBinary = path.join('repo', 'apps', 'desktop', 'vendor', 'rclone.exe');
  assert.equal(
    resolveRclonePath(path.join('repo', 'apps', 'desktop'), 'win32', undefined,
      (candidate) => candidate === developmentBinary),
    developmentBinary,
  );
  assert.equal(
    resolveRclonePath(path.join('portable', 'resources', 'app.asar'), 'win32',
      path.join('portable', 'resources'), () => false),
    'rclone',
  );
});
