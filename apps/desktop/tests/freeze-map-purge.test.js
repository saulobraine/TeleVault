'use strict';
// F4: expurgos nomeados dos Maps sem delete — teto/TTL observados e
// correlacao legitima preservada dentro da janela.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getReadSeqCursor,
  updateSequentialCursor,
  isSequentialStart,
  SEQ_CURSOR_MAX_ENTRIES,
} = require('../src/telegram/reader-helpers');
const { PrewarmCoordinator, MSG_CACHE_MAX_ENTRIES } = require('../src/telegram/prewarm');
const { RenamePairer } = require('../src/cfapi/watcher');
const { CfApiLifecycle } = require('../src/cfapi/lifecycle');
const { DEFAULT_TUNING } = require('../src/tuning');

function fakePart(msgId) {
  return { msgId, size: 100, encSize: 100, chat: { type: 'channel', id: '1', hash: 'h' } };
}

test('F4 _readSeqCursor: teto FIFO 1024, cursor recente preservado', () => {
  const storage = {};
  for (let i = 0; i < SEQ_CURSOR_MAX_ENTRIES + 500; i += 1) {
    updateSequentialCursor(storage, fakePart(i), 100 + i, false);
  }
  const cursors = getReadSeqCursor(storage);
  assert.equal(cursors.size, SEQ_CURSOR_MAX_ENTRIES);
  // O mais antigo caiu: nao e mais start sequencial.
  assert.equal(isSequentialStart(storage, fakePart(0), 101, false), false);
  // O recente continua: correlacao legitima dentro da janela preservada.
  const last = SEQ_CURSOR_MAX_ENTRIES + 499;
  assert.equal(isSequentialStart(storage, fakePart(last), 100 + last + 1, false), true);
});

test('F4 _msgCache: sweep por TTL + teto de entradas no fetchMessageBatch', async () => {
  const msgCache = new Map();
  const now = Date.now();
  // Entrada vencida (alem do TTL de 30 min) deve sair no sweep.
  msgCache.set('velha:1', { msg: {}, at: now - DEFAULT_TUNING.msgCacheTtlMs - 1000 });
  const downloads = [];
  const deps = {
    hasPreviews: () => true,
    getTuning: () => ({ ...DEFAULT_TUNING, prewarmBatch: 1000 }),
    msgCache,
    peerFor: () => 'peer',
    getMessages: async () => [{ id: 77, media: { document: {} } }],
    downloadChunk: async (part, offset) => { downloads.push(offset); return Buffer.alloc(8); },
    recordPeRegion: () => [],
    previewKey: (part) => 'k' + part.msgId,
  };
  const coordinator = new PrewarmCoordinator(deps);
  await coordinator.fetchMessageBatch(fakePart(9).chat, [77]);
  assert.equal(msgCache.has('velha:1'), false, 'entrada vencida expurgada pelo TTL');
  assert.equal(msgCache.has('channel1:77') || [...msgCache.keys()].some((k) => k.endsWith(':77')), true, 'entrada fresca fica');

  // Teto duro: enche acima do cap e confirma a poda pelo mais antigo.
  const big = new Map();
  for (let i = 0; i < MSG_CACHE_MAX_ENTRIES + 100; i += 1) {
    big.set(`c:${i}`, { msg: {}, at: now });
  }
  const deps2 = { ...deps, msgCache: big, getMessages: async () => [{ id: 999999, media: { photo: {} } }] };
  const coordinator2 = new PrewarmCoordinator(deps2);
  await coordinator2.fetchMessageBatch(fakePart(1).chat, [999999]);
  assert.ok(big.size <= MSG_CACHE_MAX_ENTRIES, `size=${big.size} deve respeitar o teto`);
  assert.equal(big.has('c:0'), false, 'mais antigo expurgado');
});

test('F4 RenamePairer._known: teto FIFO; pareamento por janela intacto', () => {
  const pairer = new RenamePairer(250, 100);
  pairer.seed(Array.from({ length: 300 }, (_, i) => `/root/f${i}.txt`));
  assert.equal(pairer.isKnown('/root/f0.txt'), false, 'mais antigo expurgado pelo teto');
  assert.equal(pairer.isKnown('/root/f299.txt'), true, 'recente preservado');

  // Dentro da janela de 250 ms o rename continua pareado apos o teto.
  pairer.recordRemoval('/root/f299.txt', 1000);
  const arrival = pairer.classifyArrival('/root/f299.txt', 1100);
  assert.equal(arrival.wasKnown, false, 'removido nao consta em _known');
  assert.equal(pairer.isKnown('/root/f299.txt'), true);

  const pairer2 = new RenamePairer(250, 100);
  pairer2.seed(['/a/b.txt']);
  pairer2.recordRemoval('/a/b.txt', 1000);
  const renamed = pairer2.classifyArrival('/other/b.txt', 1100);
  assert.equal(renamed.from, '/a/b.txt', 'correlacao legitima dentro da janela preservada');
});

test('F4 _recentEvents: sweep por janela de dedup preserva duplicado legitimo', async () => {
  const handled = [];
  const lifecycle = new CfApiLifecycle({
    syncRootPath: '/root',
    fs: { exists: () => true, stat: () => ({ mtimeMs: 42 }) },
    uploads: {
      async uploadFile() { handled.push('upload'); return { fileId: 'id', encSize: 1, size: 1 }; },
      async deleteFile() {}, async renameFile() {}, async conflictCopy() { return { fileId: 'c', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState() {} },
    log: () => {},
    dedupWindowMs: 500,
    now: () => 1000,
  });
  lifecycle._running = true;
  const ev1 = { kind: 'create', path: '/root/a.txt', isPlaceholder: false, at: 1000 };
  const ev2 = { kind: 'create', path: '/root/a.txt', isPlaceholder: false, at: 1100 };
  await lifecycle.handlePeriodicEvent(ev1);
  const afterFirst = lifecycle._recentEvents.size;
  // Duplicado dentro da janela (100 ms < 500 ms, mesmo mtime/familia): dedup.
  await lifecycle.handlePeriodicEvent(ev2);
  assert.equal(afterFirst, 1);
  // Entradas velhas sao varridas no proximo _recordEvent.
  lifecycle._recordEvent({ kind: 'change', path: '/root/b.txt', isPlaceholder: false, at: 5000 }, 43);
  assert.equal(lifecycle._recentEvents.has('/root/a.txt'.toLowerCase()), false, 'vencido expurgado');
  assert.equal(lifecycle._recentEvents.size, 1);
});
