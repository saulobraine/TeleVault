'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const { PrewarmCoordinator } = require('../src/telegram/prewarm');
const { resolveTuning, derivePrewarm } = require('../src/tuning');
const { PREWARM_FILE_RE, PREWARM_TAIL_RE, CHUNK_SIZE } = require('../src/telegram/protocol');

const PART_SIZE = 8 * 1024 * 1024;

function syntheticFiles(total = 13000) {
  const files = [];
  for (let i = 0; i < total; i++) {
    const residue = i % 13;
    const ext = residue <= 7 ? 'jpg' : residue <= 9 ? 'mp4' : residue === 10 ? 'png' : residue === 11 ? 'txt' : 'zip';
    files.push({
      path: `/pasta-${Math.floor(i / 500)}/arquivo_${i}.${ext}`,
      parts: [{ msgId: 100000 + i, size: PART_SIZE, encSize: PART_SIZE, chat: null }],
    });
  }
  return files;
}

function expectedQueueLength(files, tuning) {
  let targets = 0;
  for (const file of files.slice(0, tuning.prewarmMaxFiles)) {
    if (!PREWARM_FILE_RE.test(file.path) || !file.parts.length) continue;
    targets += 1;
    const last = file.parts[file.parts.length - 1];
    if (PREWARM_TAIL_RE.test(file.path) && (last.encSize || last.size) > CHUNK_SIZE) targets += 1;
  }
  return Math.min(targets, tuning.prewarmMaxQueue);
}

function createFakeStorage(tuning, warmImpl) {
  const impl = { trecho: async () => Buffer.alloc(16), recordPeRegion: () => [] };
  const fake = new PrewarmCoordinator({
    hasPreviews: () => true,
    getTuning: () => tuning,
    msgCache: new Map(),
    peerFor: () => null,
    getMessages: async () => [],
    downloadChunk: (...args) => impl.trecho(...args),
    recordPeRegion: (...args) => impl.recordPeRegion(...args),
    previewKey: (part) => "k" + part.msgId,
  });
  Object.defineProperties(fake, {
    _prewarmQueue: { get() { return this.queue; }, set(value) { this.queue = value; } },
    _prewarmActive: { get() { return this.activeCount; } },
    _queuedPreviewKeys: { get() { return this.queuedKeys; } },
    _trecho: { get() { return impl.trecho; }, set(value) { impl.trecho = value; } },
    _recordPeRegion: { get() { return impl.recordPeRegion; }, set(value) { impl.recordPeRegion = value; } },
  });
  fake.tuning = tuning;
  fake.warmMessageCache = warmImpl || (async () => {});
  return fake;
}

async function waitForDrain(fake) {
  for (let i = 0; i < 1000; i++) {
    if (fake._prewarmQueue.length === 0 && fake._prewarmActive === 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('prewarm não drenou');
}

test('prewarm sobre 13 mil arquivos sintéticos respeita o teto derivado em transfers 1/4/10/20/100', async () => {
  const files = syntheticFiles(13000);
  const pendingWarm = () => new Promise(() => {});

  for (const transfers of [1, 4, 10, 20, 100]) {
    const tuning = resolveTuning({ transfers });
    const derived = derivePrewarm(transfers);
    assert.equal(tuning.prewarmWorkers, derived.workers, `workers em transfers=${transfers}`);
    assert.equal(tuning.prewarmMaxFiles, derived.maxFiles, `arquivos em transfers=${transfers}`);
    assert.equal(tuning.prewarmMaxQueue, derived.maxQueue, `fila em transfers=${transfers}`);

    const fake = createFakeStorage(tuning, pendingWarm);
    const startedAt = performance.now();
    fake.prewarm(files);
    const elapsedMs = performance.now() - startedAt;

    assert.equal(fake._prewarmQueue.length, expectedQueueLength(files, tuning), `fila construída em transfers=${transfers}`);
    assert.ok(fake._prewarmQueue.length <= derived.maxQueue);
    assert.ok(elapsedMs < 2000, `montar a fila levou ${elapsedMs}ms em transfers=${transfers}`);
  }
});

test('prewarm com transfers 0 cai para o clamp 1 e workers 0 desliga sem montar fila', () => {
  assert.deepEqual(derivePrewarm(0), derivePrewarm(1));
  assert.equal(resolveTuning({ transfers: 0 }).transfers, 1);
  assert.deepEqual(derivePrewarm(100), { workers: 32, maxFiles: 800, maxQueue: 1600 });

  const files = syntheticFiles(13000);
  const disabled = createFakeStorage(resolveTuning({ transfers: 20, prewarmWorkers: 0 }), () => new Promise(() => {}));
  disabled.prewarm(files);
  assert.equal(disabled._prewarmQueue.length, 0);
  assert.equal(disabled._queuedPreviewKeys.size, 0);
});

test('prewarm deduplica listagens repetidas sem crescer a fila nem as chaves', () => {
  const files = syntheticFiles(13000);
  const fake = createFakeStorage(resolveTuning({ transfers: 4 }), () => new Promise(() => {}));

  fake.prewarm(files);
  const queueAfterFirst = fake._prewarmQueue.length;
  const keysAfterFirst = fake._queuedPreviewKeys.size;

  fake.prewarm(files);
  assert.equal(fake._prewarmQueue.length, queueAfterFirst);
  assert.equal(fake._queuedPreviewKeys.size, keysAfterFirst);
});

test('prewarm drena com no máximo workers simultâneos e limpa fila e chaves ao terminar', async () => {
  const files = syntheticFiles(13000);
  const fake = createFakeStorage(resolveTuning({ transfers: 4 }));
  let concurrent = 0;
  let maxConcurrent = 0;
  let processed = 0;
  fake._trecho = async () => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await Promise.resolve();
    concurrent -= 1;
    processed += 1;
    return Buffer.alloc(16);
  };

  fake.prewarm(files);
  await waitForDrain(fake);

  assert.equal(processed, expectedQueueLength(files, fake.tuning));
  assert.ok(maxConcurrent > 1, 'drain deve paralelizar');
  assert.ok(maxConcurrent <= fake.tuning.prewarmWorkers, 'drain não pode passar dos workers');
  assert.equal(fake._queuedPreviewKeys.size, 0, 'chaves de itens processados são removidas');
});

test('prewarm libera chaves de itens cortados pelo teto da fila para a próxima listagem poder re-enfileirar', () => {
  const tuning = resolveTuning({ transfers: 4 });
  const fake = createFakeStorage(tuning, () => new Promise(() => {}));
  const jpg = (msgId) => ({ path: `/a/foto_${msgId}.jpg`, parts: [{ msgId, size: PART_SIZE, encSize: PART_SIZE, chat: null }] });
  const mp4 = (msgId) => ({ path: `/b/video_${msgId}.mp4`, parts: [{ msgId, size: PART_SIZE, encSize: PART_SIZE, chat: null }] });

  const folderA = Array.from({ length: 200 }, (_, i) => jpg(1000 + i));
  const folderB = Array.from({ length: 200 }, (_, i) => mp4(2000 + i));

  fake.prewarm(folderA);
  assert.equal(fake._prewarmQueue.length, 200);

  fake.prewarm(folderB);
  assert.equal(fake._prewarmQueue.length, tuning.prewarmMaxQueue);
  assert.equal(fake._queuedPreviewKeys.size, fake._prewarmQueue.length, 'itens cortados do teto não podem vazar chaves');

  fake.prewarm(folderA);
  assert.equal(fake._queuedPreviewKeys.size, fake._prewarmQueue.length, 're-listar a pasta deve re-enfileirar o que foi cortado');
  assert.ok(fake._prewarmQueue.some((item) => item.part.msgId >= 1000 && item.part.msgId < 1200), 'itens da pasta A voltam para a fila');
});

test('prewarm limita extras de região PE ao teto da fila', async () => {
  const tuning = resolveTuning({ transfers: 1 });
  const fake = createFakeStorage(tuning);
  let trechoCalls = 0;
  fake._trecho = async () => { trechoCalls += 1; return Buffer.alloc(16); };
  fake._recordPeRegion = () => Array.from({ length: 500 }, (_, i) => (i + 1) * 8192);
  const file = { path: '/apps/app.exe', parts: [{ msgId: 42, size: PART_SIZE, chat: null }] };

  fake.prewarm([file]);
  await waitForDrain(fake);

  assert.equal(trechoCalls, 1 + tuning.prewarmMaxQueue, 'extras cortados pelo teto não podem ser processados');
  assert.equal(fake._queuedPreviewKeys.size, 0, 'chaves de extras cortados são liberadas');
});

test('drain com erros injetados em _trecho e warm rejeitando limpa fila, chaves e respeita workers', async () => {
  const files = syntheticFiles(13000);
  const tuning = resolveTuning({ transfers: 4 });
  const fake = createFakeStorage(tuning, async () => { throw new Error('rede caiu'); });
  let calls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  fake._trecho = async () => {
    calls += 1;
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await Promise.resolve();
    concurrent -= 1;
    if (calls % 3 === 0) throw new Error('trecho falhou');
    return Buffer.alloc(16);
  };

  fake.prewarm(files);
  await waitForDrain(fake);

  assert.equal(calls, expectedQueueLength(files, tuning), 'todo item da fila é tentado uma vez, mesmo com erro');
  assert.ok(maxConcurrent > 1 && maxConcurrent <= tuning.prewarmWorkers);
  assert.equal(fake._prewarmQueue.length, 0);
  assert.equal(fake._prewarmActive, 0);
  assert.equal(fake._queuedPreviewKeys.size, 0, 'erro em item não pode vazar chave');
});

test('prewarm ignora entradas nulas ou sem partes sem derrubar a listagem inteira', () => {
  const fake = createFakeStorage(resolveTuning({ transfers: 4 }), () => new Promise(() => {}));
  const good = { path: '/a/foto_1.jpg', parts: [{ msgId: 7001, size: PART_SIZE, encSize: PART_SIZE, chat: null }] };

  assert.doesNotThrow(() => fake.prewarm([null, undefined, { path: undefined, parts: [{ msgId: 1, chat: null }] }, { path: '/x.jpg', parts: null }, good]));
  assert.equal(fake._prewarmQueue.length, 1, 'entrada valida ao lado de lixo ainda entra na fila');
  assert.equal(fake._queuedPreviewKeys.size, 1);
});

test('desligar prewarm ao vivo (workers 0) esvazia fila e chaves em vez de deixar orfas', () => {
  const tuning = resolveTuning({ transfers: 4 });
  const fake = createFakeStorage(tuning, () => new Promise(() => {}));
  const files = Array.from({ length: 10 }, (_, i) => ({
    path: `/a/foto_${i}.jpg`,
    parts: [{ msgId: 8000 + i, size: PART_SIZE, encSize: PART_SIZE, chat: null }],
  }));

  fake.prewarm(files);
  assert.equal(fake._prewarmQueue.length, 10);
  assert.equal(fake._queuedPreviewKeys.size, 10);

  Object.assign(tuning, resolveTuning({ transfers: 4, prewarmWorkers: 0 }));
  fake.drainQueue();

  assert.equal(fake._prewarmQueue.length, 0, 'fila pendente e descartada com workers 0');
  assert.equal(fake._queuedPreviewKeys.size, 0, 'chaves de itens descartados nao vazam');
});
