'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { PrewarmCoordinator } = require('../src/telegram/prewarm');
const { TelegramStorage } = require('../src/telegram');
const { DEFAULT_TUNING } = require('../src/tuning');

function fakeDeps(overrides = {}) {
  const downloads = [];
  const tuning = { ...DEFAULT_TUNING, prewarmWorkers: 2, prewarmMaxFiles: 10, prewarmMaxQueue: 100, prewarmBatch: 50 };
  const deps = {
    hasPreviews: () => true,
    getTuning: () => tuning,
    msgCache: new Map(),
    peerFor: () => 'peer',
    getMessages: async () => [],
    downloadChunk: async (part, offset, enc) => {
      downloads.push({ offset, enc, msgId: part.msgId });
      return Buffer.alloc(8);
    },
    recordPeRegion: () => [2048],
    previewKey: (part, enc) => `k${part.msgId}:${enc ? 'e' : 'p'}`,
    ...overrides,
  };
  return { deps, downloads };
}

function mediaFile() {
  return {
    path: '/photos/a.jpg',
    parts: [{ msgId: 9, size: 100, chat: { type: 'channel', id: '5', hash: '6' } }],
  };
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

test('PrewarmCoordinator nao aquece nada sem cache de previews', async () => {
  const { deps, downloads } = fakeDeps({ hasPreviews: () => false });
  const coordinator = new PrewarmCoordinator(deps);
  coordinator.prewarm([mediaFile()]);
  await flush();
  assert.equal(downloads.length, 0);
});

test('PrewarmCoordinator baixa o primeiro chunk e enfileira a regiao PE extra', async () => {
  const { deps, downloads } = fakeDeps();
  const coordinator = new PrewarmCoordinator(deps);
  coordinator.prewarm([mediaFile()]);
  await flush();
  assert.deepEqual(downloads.map((d) => [d.offset, d.enc]), [[0, false], [2048, false]]);
});

test('TelegramStorage preserva a API publica do prewarm delegando ao coordenador', async () => {
  const storage = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  assert.equal(typeof storage.prewarm, 'function');
  assert.equal(typeof storage._collectPrewarmTargets, 'function');
  assert.equal(typeof storage._warmMessageCache, 'function');
  assert.equal(typeof storage._fetchMessageBatch, 'function');
  assert.equal(typeof storage._processPrewarmItem, 'function');
  assert.equal(typeof storage._drainPrewarmQueue, 'function');
  assert.equal(storage._collectPrewarmTargets(mediaFile()).length, 1);
  storage.prewarm([mediaFile()]); // sem previews configurado: no-op, nao lanca
  assert.equal(storage._prewarmQueue, undefined, 'estado da fila mora no coordenador, nao no storage');
});
