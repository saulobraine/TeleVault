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

function writeSizedStub(filePath, size) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(size));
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
    // Vendor blobs (P1-4): gate exige tamanho minimo real, stub 'stub' reprova.
    writeSizedStub(path.join(tmpDir, 'resources', 'vendor', 'rclone.exe'), 1000001);
    writeSizedStub(path.join(tmpDir, 'resources', 'vendor', 'winfsp.msi'), 100001);

    verifyPackedResources(tmpDir, 'win32');

    fs.unlinkSync(required[1]);
    assert.throws(
      () => verifyPackedResources(tmpDir, 'win32'),
      /televault_shellext\.dll/
    );

    // Linux mirror: bare (extensionless) native names, gated like win32.
    const linuxDir = path.join(tmpDir, 'linux-out');
    const linuxRequired = [
      path.join(linuxDir, 'resources', 'vendor', 'televault-safe-open', 'televault-safe-open-helper'),
      path.join(linuxDir, 'resources', 'vendor', 'televault-cfapi', 'bin', 'televault-cfapi'),
    ];
    for (const file of linuxRequired) {
      writeDummyFile(file);
    }
    verifyPackedResources(linuxDir, 'linux');

    fs.unlinkSync(linuxRequired[0]);
    assert.throws(
      () => verifyPackedResources(linuxDir, 'linux'),
      /televault-safe-open-helper$/
    );

    // Platforms without a gate keep the silent return.
    verifyPackedResources(path.join(tmpDir, 'nonexistent'), 'darwin');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('nsis explicito perMachine:false (instalacao por usuario, HKCU da extensao no usuario certo)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build.nsis.perMachine, false);
});

test('build:shellext compila a shell extension e copia o dll versionado', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  const script = pkg.scripts['build:shellext'] || '';
  assert.match(script, /televault-shellext/);
  assert.match(script, /televault_shellext\.dll/);
});

function releaseWorkflow() {
  return fs.readFileSync(path.resolve(DESKTOP_ROOT, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
}

test('release.yml recompila binarios nativos com builds travados e prova por smoke', () => {
  const yml = releaseWorkflow();
  assert.match(yml, /build:cfapi/);
  assert.match(yml, /build:safe-open/);
  assert.match(yml, /build:shellext/);
  assert.match(yml, /smoke-native-bins/);
});

test('release.yml so empacota depois do smoke dos binarios nativos', () => {
  const yml = releaseWorkflow();
  const smokeAt = yml.indexOf('smoke-native-bins');
  const packAt = yml.indexOf('electron-builder', smokeAt);
  assert.ok(smokeAt >= 0 && packAt > smokeAt, 'smoke deve preceder o empacotamento');
});

test('CLSIDs da shell extension batem entre JSON canonico, TS, installer.nsh e com.rs', () => {
  const canonical = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'build', 'shell-ext-clsids.json'), 'utf8'));
  const { SHELL_EXT_CLSIDS } = require('../src/cfapi/shell-ext-registrar');
  assert.deepEqual({ ...SHELL_EXT_CLSIDS }, canonical);

  const expected = Object.values(canonical).map((v) => v.toUpperCase()).sort();

  const nsh = fs.readFileSync(path.join(DESKTOP_ROOT, 'build', 'installer.nsh'), 'utf8');
  const nshGuids = [...new Set([...nsh.matchAll(/\{[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27,}\}/g)].map((m) => m[0].toUpperCase()))].sort();
  assert.deepEqual(nshGuids, expected, 'installer.nsh CLSIDs divergem do JSON canonico');

  const rs = fs.readFileSync(path.join(DESKTOP_ROOT, 'vendor', 'televault-shellext', 'src', 'com.rs'), 'utf8');
  const rsGuids = [...rs.matchAll(/const\s+CLSID_\w+[^=]*=\s*GUID::from_u128\(0x([0-9A-Fa-f_]+)\)/g)].map((m) => {
    const hex = m[1].replace(/_/g, '').toUpperCase().padStart(32, '0');
    return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}`;
  }).sort();
  assert.deepEqual(rsGuids, expected, 'com.rs CLSIDs divergem do JSON canonico');
});

test('build:cfapi e build:shellext usam --locked (sem --frozen) para nao reescrever Cargo.lock em silencio', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
  for (const name of ['build:cfapi', 'build:shellext']) {
    assert.match(pkg.scripts[name], /--locked/, name + ' must use --locked');
    assert.doesNotMatch(pkg.scripts[name], /--frozen/, name + ' must not use --frozen');
  }
});
