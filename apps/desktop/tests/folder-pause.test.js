'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FolderChannelSync } = require('../src/folders/folder-channel-sync.js');

function makeSync(pastas) {
  const index = {
    meta: { pastas },
    allNodes: () => [],
    liveMeta() { return this.meta; },
    changedCount: 0,
    changed() { this.changedCount += 1; },
    get: () => null,
    mkdirp() {},
  };
  const sync = new FolderChannelSync({ config: { pastasCanais: true }, index, tg: {}, log() {} });
  return { sync, index };
}

test('pause(key) marca off preservando lastId e reactivate(key) volta', () => {
  const pastas = { '/docs': { path: '/Docs', title: 'Docs', ref: { id: 1 }, lastId: 7, at: 1 } };
  const { sync, index } = makeSync(pastas);
  const chave = sync.list()[0].chave;
  assert.equal(typeof sync.pause, 'function');
  const paused = sync.pause(chave);
  assert.equal(paused.off, true);
  assert.equal(paused.lastId, 7, 'lastId preservado na pausa (retomada continua de onde parou)');
  assert.equal(index.changedCount, 1);
  assert.equal(sync.list()[0].off, true);
  const back = sync.reactivate(chave);
  assert.equal(back.off, false);
  assert.equal(index.changedCount, 2);
});

test('pause rejeita chave desconhecida e canal apagado', () => {
  const { sync } = makeSync({ '/gone': { path: '/Gone', title: 'Gone', ref: { id: 2 }, apagado: true } });
  assert.throws(() => sync.pause('missing'), /não encontrada/i);
  assert.throws(() => sync.pause(sync.list()[0].chave), /apagado/i);
});
