'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ensurePlaceholderMaterialized, CfApiRuntime } = require('../src/main/cfapi-runtime');

test('ensurePlaceholderMaterialized materializa pasta pai e arquivo aninhado ausentes em disco sem chamar fs.existsSync', async (t) => {
  const calls = [];
  const syncRoot = 'C:\\Users\\Test\\TeleVault';
  const indexMap = new Map([
    ['/ConservasBraine', { path: '/ConservasBraine', type: 'dir', mtime: 1000, ctime: 900 }],
    [
      '/ConservasBraine/IMG_20230728_185820.jpg',
      {
        path: '/ConservasBraine/IMG_20230728_185820.jpg',
        type: 'file',
        size: 4096,
        mtime: 2000,
        ctime: 1500,
        parts: [{ msgId: 778899, size: 4096, encSize: 4124 }],
      },
    ],
  ]);

  const origExistsSync = fs.existsSync;
  let syncChecks = 0;
  fs.existsSync = () => { syncChecks += 1; return false; };
  t.after(() => { fs.existsSync = origExistsSync; });

  await ensurePlaceholderMaterialized(
    syncRoot,
    '/ConservasBraine/IMG_20230728_185820.jpg',
    { get: (p) => indexMap.get(p) },
    async (cmd) => { calls.push(cmd); return { ok: true }; },
    async () => false,
  );

  assert.equal(syncChecks, 0, 'Nao deve chamar fs.existsSync na main thread');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].action, 'createPlaceholder');
  assert.equal(calls[0].path, 'ConservasBraine');
  assert.equal(calls[0].isDir, true);
  assert.equal(calls[0].fileId, '/ConservasBraine');

  assert.equal(calls[1].action, 'createPlaceholder');
  assert.equal(calls[1].path, 'ConservasBraine/IMG_20230728_185820.jpg');
  assert.equal(calls[1].isDir, false);
  assert.equal(calls[1].size, 4096);
  assert.equal(calls[1].encSize, 4124);
  assert.equal(calls[1].fileId, '778899');
});

test('ensurePlaceholderMaterialized nao chama createPlaceholder se arquivo ja existe em disco (existsAsync)', async () => {
  const calls = [];
  const syncRoot = 'C:\\Users\\Test\\TeleVault';
  const targetFull = path.join(syncRoot, 'Docs/existente.pdf');

  await ensurePlaceholderMaterialized(
    syncRoot,
    '/Docs/existente.pdf',
    { get: () => ({ path: '/Docs/existente.pdf', type: 'file', size: 100, parts: [] }) },
    async (cmd) => { calls.push(cmd); return { ok: true }; },
    async (p) => p === targetFull,
  );

  assert.equal(calls.length, 0);
});

test('CfApiRuntime.performFileAction pin materializa placeholder antes de hydratePlaceholder sem bloquear main thread', async (t) => {
  const calls = [];
  const indexMap = new Map([
    [
      '/ConservasBraine/IMG_20230728_185820.jpg',
      {
        path: '/ConservasBraine/IMG_20230728_185820.jpg',
        type: 'file',
        size: 1024,
        mtime: 3000,
        parts: [{ msgId: 112233, size: 1024, encSize: 1052 }],
      },
    ],
  ]);

  const origExistsSync = fs.existsSync;
  let syncChecks = 0;
  fs.existsSync = () => { syncChecks += 1; return false; };
  t.after(() => { fs.existsSync = origExistsSync; });

  const runtime = new CfApiRuntime(
    { index: { get: (p) => indexMap.get(p), nodes: indexMap } },
    { syncRootPath: 'C:\\NonExistentSyncRootForTest', log: () => {} },
  );
  runtime._manager = {
    sendCommand: async (cmd) => {
      calls.push(cmd);
      return { ok: true };
    },
  };

  await runtime.performFileAction('pin', '/ConservasBraine/IMG_20230728_185820.jpg');

  assert.equal(syncChecks, 0);
  assert.deepEqual(
    calls.map((c) => [c.action, c.path]),
    [
      ['createPlaceholder', 'ConservasBraine'],
      ['createPlaceholder', 'ConservasBraine/IMG_20230728_185820.jpg'],
      ['hydratePlaceholder', 'ConservasBraine/IMG_20230728_185820.jpg'],
    ],
  );
});
