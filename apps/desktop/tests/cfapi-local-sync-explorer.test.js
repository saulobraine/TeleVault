'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CfApiManager } = require('../src/cfapi');
const { CfApiRuntime } = require('../src/main/cfapi-runtime');
const { normalizeRelPath } = require('../src/main/cfapi-materialize');
const { SuppressedPaths } = require('../src/cfapi/reconciler');
const { recordTransferComplete } = require('../src/engine/engine-ops');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'televault-local-sync-explorer-'));
}

test('CfApiManager.notifyRemotePathChanged invalidates cache, marks dirty dirs up to root, and schedules snapshot sync', () => {
  const manager = Object.create(CfApiManager.prototype);
  const invalidated = [];
  const dirty = [];
  let scheduled = 0;

  manager.invalidatePlaceholderCache = (dir) => invalidated.push(dir);
  manager.markSnapshotDirDirty = (dir) => dirty.push(dir);
  manager.scheduleDirectorySnapshotSync = () => { scheduled++; };

  manager.notifyRemotePathChanged('/Computadores/HOST/Fotos (1234abcd)/arquivo.txt');

  assert.deepEqual(invalidated, [
    'Computadores/HOST/Fotos (1234abcd)',
    'Computadores/HOST',
    'Computadores',
    '',
  ]);
  assert.deepEqual(dirty, [
    'Computadores/HOST/Fotos (1234abcd)',
    'Computadores/HOST',
    'Computadores',
    '',
  ]);
  assert.equal(scheduled, 1);
});

test('normalizeRelPath and CfApiManager.notifyRemotePathChanged strip trailing slashes and reject dot segments', () => {
  assert.equal(normalizeRelPath('/Computadores/HOST/Pasta/arquivo.txt///'), 'Computadores/HOST/Pasta/arquivo.txt');
  assert.equal(normalizeRelPath('/Computadores/./Pasta/arquivo.txt'), '');
  assert.equal(normalizeRelPath('/Computadores/../Windows/System32/cmd.exe'), '');

  const manager = Object.create(CfApiManager.prototype);
  const invalidated = [];
  const dirty = [];
  let scheduled = 0;

  manager.invalidatePlaceholderCache = (dir) => invalidated.push(dir);
  manager.markSnapshotDirDirty = (dir) => dirty.push(dir);
  manager.scheduleDirectorySnapshotSync = () => { scheduled++; };

  manager.notifyRemotePathChanged('/Computadores/./HOST/arquivo.txt');
  manager.notifyRemotePathChanged('/Computadores/../secret/arquivo.txt');
  assert.deepEqual(invalidated, []);
  assert.deepEqual(dirty, []);
  assert.equal(scheduled, 0);

  manager.notifyRemotePathChanged('/Computadores/HOST/Pasta/arquivo.txt/');
  assert.deepEqual(invalidated, ['Computadores/HOST/Pasta', 'Computadores/HOST', 'Computadores', '']);
  assert.deepEqual(dirty, ['Computadores/HOST/Pasta', 'Computadores/HOST', 'Computadores', '']);
  assert.equal(scheduled, 1);
});

test('CfApiRuntime.onRemotePathUpdated deduplicates simultaneous in-flight syncs per relPath', async () => {
  const syncRootPath = makeTempDir();
  try {
    const remoteFile = '/Computadores/HOST/Fotos (1234abcd)/arquivo.txt';
    const nodes = new Map([
      ['/Computadores', { path: '/Computadores', type: 'dir', mtime: 100 }],
      ['/Computadores/HOST', { path: '/Computadores/HOST', type: 'dir', mtime: 200 }],
      ['/Computadores/HOST/Fotos (1234abcd)', { path: '/Computadores/HOST/Fotos (1234abcd)', type: 'dir', mtime: 300 }],
      [remoteFile, { path: remoteFile, type: 'file', fileId: 'fid-1', size: 42, mtime: 400, parts: [{ msgId: 99, size: 42, encSize: 70 }] }],
    ]);

    const runtime = new CfApiRuntime(
      { index: { get: (p) => nodes.get(p) ?? null }, config: {} },
      { syncRootPath, log: () => {} },
    );

    const commands = [];
    const notifiedPaths = [];
    runtime._running = true;
    runtime._suppressedPaths = new SuppressedPaths(5000);
    runtime._manager = {
      sendCommand: async (cmd) => {
        commands.push(cmd);
        return { ok: true };
      },
      notifyRemotePathChanged: (p) => notifiedPaths.push(p),
    };

    // Simultaneous burst for the same path -> only one in-flight chain runs.
    runtime.onRemotePathUpdated(remoteFile);
    runtime.onRemotePathUpdated(remoteFile);
    runtime.onRemotePathUpdated(`${remoteFile}/`);

    await new Promise((resolve) => setTimeout(resolve, 260));

    const creates = commands.filter((cmd) => cmd.action === 'createPlaceholder');
    assert.deepEqual(
      creates.map((cmd) => [cmd.path, cmd.isDir]),
      [
        ['Computadores', true],
        ['Computadores/HOST', true],
        ['Computadores/HOST/Fotos (1234abcd)', true],
        ['Computadores/HOST/Fotos (1234abcd)/arquivo.txt', false],
      ],
    );
    assert.deepEqual(notifiedPaths, ['Computadores/HOST/Fotos (1234abcd)/arquivo.txt']);
  } finally {
    fs.rmSync(syncRootPath, { recursive: true, force: true });
  }
});

test('CfApiRuntime.onRemotePathUpdated materializes placeholder chain with suppression, marks snapshot dirty, and coalesces notifyShellItem', async () => {
  const syncRootPath = makeTempDir();
  try {
    const remoteFile = '/Computadores/HOST/Fotos (1234abcd)/arquivo.txt';
    const nodes = new Map([
      ['/Computadores', { path: '/Computadores', type: 'dir', mtime: 100 }],
      ['/Computadores/HOST', { path: '/Computadores/HOST', type: 'dir', mtime: 200 }],
      ['/Computadores/HOST/Fotos (1234abcd)', { path: '/Computadores/HOST/Fotos (1234abcd)', type: 'dir', mtime: 300 }],
      [remoteFile, { path: remoteFile, type: 'file', fileId: 'fid-1', size: 42, mtime: 400, parts: [{ msgId: 99, size: 42, encSize: 70 }] }],
    ]);

    const engine = {
      index: { get: (p) => nodes.get(p) ?? null },
      config: {},
    };
    const logs = [];
    const runtime = new CfApiRuntime(engine, { syncRootPath, log: (...args) => logs.push(args.join(' ')) });

    const commands = [];
    const notifiedPaths = [];
    const suppressedAtCreate = new Map();
    const suppressed = new SuppressedPaths(5000);

    runtime._running = true;
    runtime._suppressedPaths = suppressed;
    runtime._manager = {
      sendCommand: async (cmd) => {
        commands.push(cmd);
        if (cmd.action === 'createPlaceholder') {
          suppressedAtCreate.set(cmd.path, suppressed.isSuppressed(cmd.path));
        }
        return { ok: true };
      },
      notifyRemotePathChanged: (p) => {
        notifiedPaths.push(p);
      },
    };

    runtime.onRemotePathUpdated(remoteFile);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Second burst upload in the same folder should coalesce notifyShellItem.
    runtime.onRemotePathUpdated(remoteFile);

    await new Promise((resolve) => setTimeout(resolve, 260));

    const creates = commands.filter((cmd) => cmd.action === 'createPlaceholder');
    assert.deepEqual(
      creates.map((cmd) => [cmd.path, cmd.isDir]),
      [
        ['Computadores', true],
        ['Computadores/HOST', true],
        ['Computadores/HOST/Fotos (1234abcd)', true],
        ['Computadores/HOST/Fotos (1234abcd)/arquivo.txt', false],
        ['Computadores', true],
        ['Computadores/HOST', true],
        ['Computadores/HOST/Fotos (1234abcd)', true],
        ['Computadores/HOST/Fotos (1234abcd)/arquivo.txt', false],
      ],
    );

    assert.equal(suppressedAtCreate.get('Computadores'), true);
    assert.equal(suppressedAtCreate.get('Computadores/HOST'), true);
    assert.equal(suppressedAtCreate.get('Computadores/HOST/Fotos (1234abcd)'), true);
    assert.equal(suppressedAtCreate.get('Computadores/HOST/Fotos (1234abcd)/arquivo.txt'), true);

    assert.deepEqual(notifiedPaths, [
      'Computadores/HOST/Fotos (1234abcd)/arquivo.txt',
      'Computadores/HOST/Fotos (1234abcd)/arquivo.txt',
    ]);

    const shellNotifies = commands.filter((cmd) => cmd.action === 'notifyShellItem');
    assert.deepEqual(
      shellNotifies.map((cmd) => cmd.path),
      [
        'Computadores/HOST/Fotos (1234abcd)',
        'Computadores/HOST',
        'Computadores',
        '',
      ],
    );
    assert.equal(logs.length, 0);
  } finally {
    fs.rmSync(syncRootPath, { recursive: true, force: true });
  }
});

test('CfApiRuntime.onRemotePathUpdated logs and swallows sidecar failures without throwing', async () => {
  const syncRootPath = makeTempDir();
  try {
    const logs = [];
    const runtime = new CfApiRuntime(
      { index: { get: () => null }, config: {} },
      { syncRootPath, log: (...args) => logs.push(args.join(' ')) },
    );
    runtime._running = true;
    runtime._suppressedPaths = new SuppressedPaths(5000);
    runtime._manager = {
      sendCommand: async () => { throw new Error('sidecar boom'); },
      notifyRemotePathChanged: () => {},
    };

    assert.doesNotThrow(() => runtime.onRemotePathUpdated('/Computadores/HOST/Pasta/arquivo.txt'));
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.ok(logs.some((line) => line.includes('sidecar boom')));
  } finally {
    fs.rmSync(syncRootPath, { recursive: true, force: true });
  }
});

test('recordTransferComplete notifies _nativeMount.onRemotePathUpdated only for uploads and swallows errors', () => {
  const calls = [];
  const logs = [];
  const engine = {
    config: { transfersSimultaneas: 2 },
    server: { setMaxUploads: () => {} },
    miniaturas: null,
    _transferHistory: [],
    _emit: () => {},
    log: (...args) => logs.push(args.join(' ')),
    _nativeMount: {
      onRemotePathUpdated: (p) => {
        calls.push(p);
        if (p.includes('boom')) throw new Error('notify boom');
      },
    },
  };

  recordTransferComplete(engine, {
    id: '1',
    type: 'concluído',
    direction: 'download',
    name: 'a.txt',
    path: '/Computadores/HOST/Pasta/a.txt',
    done: 10,
    total: 10,
  });
  assert.deepEqual(calls, []);

  recordTransferComplete(engine, {
    id: '2',
    type: 'concluído',
    direction: 'upload',
    name: 'b.txt',
    path: '/Computadores/HOST/Pasta/b.txt',
    done: 10,
    total: 10,
  });
  assert.deepEqual(calls, ['/Computadores/HOST/Pasta/b.txt']);

  assert.doesNotThrow(() => {
    recordTransferComplete(engine, {
      id: '3',
      type: 'concluído',
      direction: 'upload',
      name: 'boom.txt',
      path: '/Computadores/HOST/Pasta/boom.txt',
      done: 10,
      total: 10,
    });
  });
  assert.ok(logs.some((line) => line.includes('notify boom')));
});
