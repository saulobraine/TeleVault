'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DESKTOP_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeDummyFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'stub');
}

test('package.json excludes televault-shellext build sources and includes installer.nsh', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  const vendorFilters = pkg.build.extraResources[0].filter;
  for (const required of [
    '!televault-shellext/target/**',
    '!televault-shellext/src/**',
    '!televault-shellext/Cargo.toml',
    '!televault-shellext/Cargo.lock',
  ]) {
    assert.ok(vendorFilters.includes(required), `missing filter: ${required}`);
  }
  assert.equal(pkg.build.nsis.include, 'build/installer.nsh');
});

test('installer.nsh cleans HKCU shell extension keys on uninstall without deleting user data', () => {
  const nshPath = path.join(DESKTOP_ROOT, 'build', 'installer.nsh');
  const content = fs.readFileSync(nshPath, 'utf8');

  assert.match(content, /!macro\s+customUnInstall/);
  assert.match(content, /!macroend/);

  for (let i = 1; i <= 6; i += 1) {
    const clsid = `{A1B2C3D4-7E1E-4A01-9001-00000000000${i}}`;
    assert.ok(content.includes(clsid), `missing CLSID cleanup: ${clsid}`);
  }

  assert.ok(content.includes(String.raw`Software\Classes\*\shellex\ContextMenuHandlers\TeleVault`));
  assert.ok(content.includes(String.raw`Software\Classes\Directory\shellex\ContextMenuHandlers\TeleVault`));
  assert.ok(content.includes(String.raw`ShellIconOverlayIdentifiers\  TeleVaultSynced`));
  assert.ok(content.includes(String.raw`ShellIconOverlayIdentifiers\  TeleVaultSyncing`));
  assert.ok(content.includes(String.raw`ShellIconOverlayIdentifiers\  TeleVaultError`));
  assert.ok(content.includes('SyncRootManager'));
  assert.ok(!/\bHKLM\b/.test(content), 'must only touch HKCU, never HKLM');
  assert.ok(!/\$PROFILE\\TeleVault/i.test(content), 'must never delete user SyncRoot');
  assert.ok(!/\$APPDATA\\TeleVault/i.test(content), 'must never delete user AppData');
});

test('verifyPackedResources validates required Windows binaries and icon', () => {
  const { verifyPackedResources } = require('../build/afterPack.js');
  assert.equal(typeof verifyPackedResources, 'function');

  const tmpDir = makeTempDir('televault-afterpack-');
  try {
    const required = [
      path.join(tmpDir, 'resources', 'vendor', 'televault-cfapi', 'bin', 'televault-cfapi.exe'),
      path.join(tmpDir, 'resources', 'vendor', 'televault-shellext', 'bin', 'televault_shellext.dll'),
      path.join(tmpDir, 'resources', 'vendor', 'televault-safe-open', 'televault-safe-open-helper.exe'),
      path.join(tmpDir, 'resources', 'assets', 'icon.ico'),
    ];
    for (const file of required) {
      writeDummyFile(file);
    }

    verifyPackedResources(tmpDir, 'win32');
    verifyPackedResources(path.join(tmpDir, 'nonexistent'), 'linux');

    fs.unlinkSync(required[1]);
    assert.throws(
      () => verifyPackedResources(tmpDir, 'win32'),
      /televault_shellext\.dll/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
