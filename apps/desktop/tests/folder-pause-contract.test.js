'use strict';
// Contract audit regressions for the per-folder pause wire: a paused folder
// must not be silently reactivated by upload routing or pending processing,
// and pause -> resume must keep lastId (resume continues where pause stopped).

const test = require('node:test');
const assert = require('node:assert/strict');
const { FolderChannelSync } = require('../src/folders/folder-channel-sync.js');

function makeSync(pastas, nodesByPath = {}) {
  const calls = { createChannel: 0, ensureNoAutoDelete: 0, relocate: 0 };
  const index = {
    meta: { pastas },
    allNodes: () => [],
    liveMeta() { return this.meta; },
    changed() {},
    get: (p) => nodesByPath[p] || null,
    mkdirp() {},
  };
  const tg = {
    async createChannel() { calls.createChannel++; return { type: 'channel', id: 'new', hash: 'h' }; },
    async ensureChannelNoAutoDelete() { calls.ensureNoAutoDelete++; },
  };
  const sync = new FolderChannelSync({ config: { pastasCanais: true }, index, tg, log() {} });
  sync.relocateFolder = async () => { calls.relocate++; };
  return { sync, index, calls };
}

const DOCS_DIR = { '/Docs': { path: '/Docs', type: 'dir' } };

test('channelForPath em pasta pausada devolve null e não reativa o canal', async () => {
  const pastas = { '/docs': { path: '/Docs', title: 'Docs', ref: { id: 1 }, lastId: 7, at: 1 } };
  const { sync, calls } = makeSync(pastas, DOCS_DIR);
  const entry = sync.pause(sync.list()[0].chave);
  const ref = await sync.channelForPath('/Docs/file.txt');
  assert.equal(ref, null, 'pausada não publica pelo canal da pasta');
  assert.equal(entry.off, true);
  assert.equal(entry.lastId, 7);
  assert.equal(calls.createChannel, 0);
  assert.equal(calls.ensureNoAutoDelete, 0);
});

test('processPending em pasta pausada não reloca nem reativa', async () => {
  const pastas = { '/docs': { path: '/Docs', title: 'Docs', ref: { id: 1 }, lastId: 7, at: 1 } };
  const { sync, calls } = makeSync(pastas, DOCS_DIR);
  const entry = sync.pause(sync.list()[0].chave);
  sync.pending.add('/Docs');
  await sync.processPending();
  assert.equal(calls.relocate, 0);
  assert.equal(calls.createChannel, 0);
  assert.equal(entry.off, true);
  assert.equal(entry.lastId, 7);
});

test('retomada de pausa preserva lastId; retomada de pasta removida zera lastId', () => {
  const pastas = { '/docs': { path: '/Docs', title: 'Docs', ref: { id: 1 }, lastId: 7, at: 1 } };
  const { sync } = makeSync(pastas, DOCS_DIR);
  const chave = sync.list()[0].chave;
  sync.pause(chave);
  const resumed = sync.reactivate(chave);
  assert.equal(resumed.off, false);
  assert.equal(resumed.lastId, 7, 'pause -> retomar continua de onde parou');

  const removed = makeSync(
    { '/gone': { path: '/Gone', title: 'Gone', ref: { id: 2 }, lastId: 9, off: true, at: 1 } },
    { '/Gone': { path: '/Gone', type: 'dir' } },
  );
  const restored = removed.sync.reactivate(removed.sync.list()[0].chave);
  assert.equal(restored.off, false);
  assert.equal(restored.lastId, 0, 'pasta removida e recriada reimporta do zero');
});

test('pausar uma pasta não afeta o canal da irmã ativa', async () => {
  const pastas = {
    '/docs': { path: '/Docs', title: 'Docs', ref: { id: 1 }, lastId: 7, at: 1 },
    '/fotos': { path: '/Fotos', title: 'Fotos', ref: { id: 2 }, lastId: 3, at: 1 },
  };
  const { sync } = makeSync(pastas, { ...DOCS_DIR, '/Fotos': { path: '/Fotos', type: 'dir' } });
  sync.pause(sync.list().find((row) => row.path === '/Docs').chave);
  const ref = await sync.channelForPath('/Fotos/foto.jpg');
  assert.equal(ref && ref.id, 2);
});
