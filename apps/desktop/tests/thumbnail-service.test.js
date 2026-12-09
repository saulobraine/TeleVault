'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ThumbnailService, MAX_THUMBNAIL_BYTES, thumbnailVersion } = require('../src/main/thumbnail-service');
require('../src/telegram/reader'); // attach getCachedThumbnail to TelegramStorage prototype
const { TelegramStorage } = require('../src/telegram/storage');
const { Api } = require('telegram');

function pngBytes() {
  return Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
}

function node(parts = [{ msgId: 1, chat: { type: 'channel', id: 'abc' } }]) {
  return { type: 'file', parts };
}

function service(overrides = {}) {
  let gets = 0;
  let localChecks = 0;
  let remoteCalls = 0;
  const deps = {
    getIndexNode: () => node(),
    getTelegram: () => ({ async getCachedThumbnail(_part, signal) { remoteCalls++; if (signal?.aborted) return null; return null; } }),
    getLocalPath: () => { localChecks++; return null; },
    isPlaceholder: async () => null,
    ...overrides,
  };
  return { instance: new ThumbnailService(deps), deps, counts: () => ({ gets, localChecks, remoteCalls }) };
}

test('remote metadata cached image bytes returned with validated MIME and reused from cache', async () => {
  let calls = 0;
  const { instance } = service({ getTelegram: () => ({ async getCachedThumbnail() { calls++; return { data: pngBytes(), mime: 'image/png' }; } }) });
  const first = await instance.get('photo.jpg');
  const second = await instance.get('photo.jpg');
  assert.equal(first.ok, true);
  assert.match(first.dataUrl, /^data:image\/png;base64,/);
  assert.equal(second.dataUrl, first.dataUrl);
  assert.equal(calls, 1);
});

test('thumbnail cache invalidates when index content/part fingerprint changes', async () => {
  let currentMsgId = 1;
  let calls = 0;
  const { instance } = service({
    getIndexNode: () => node([{ msgId: currentMsgId, size: 10, encSize: 20, chat: { type: 'channel', id: 'abc' } }]),
    getTelegram: () => ({ async getCachedThumbnail() {
      calls++;
      return { data: pngBytes(), mime: 'image/png' };
    } }),
  });
  await instance.get('photo.jpg');
  await instance.get('photo.jpg');
  assert.equal(calls, 1, 'identical content fingerprint should hit cache');
  currentMsgId = 2;
  await instance.get('photo.jpg');
  assert.equal(calls, 2, 'new Telegram part/message must invalidate prior thumbnail');
});

test('online-only placeholder never reaches local path/stat/read even when remote thumb absent', async () => {
  let localPathCalls = 0;
  let probeCalls = 0;
  let readCalls = 0;
  const { instance } = service({
    getTelegram: () => ({ async getCachedThumbnail() { return null; } }),
    getLocalPath: () => { localPathCalls++; return 'C:/SyncRoot/online.jpg'; },
    isPlaceholder: async () => { probeCalls++; return true; },
    readLocalImage: async () => { readCalls++; return pngBytes(); },
  });
  const result = await instance.get('online.jpg');
  assert.deepEqual(result, { ok: false, reason: 'unsafe-placeholder' });
  assert.equal(probeCalls, 1);
  assert.equal(localPathCalls, 1);
  assert.equal(readCalls, 0, 'placeholder path must never be stat/open/read');
});

test('unknown/failed placeholder probe fails closed and never reads local bytes', async () => {
  let localPathCalls = 0;
  let readCalls = 0;
  const { instance } = service({
    getTelegram: () => ({ async getCachedThumbnail() { return null; } }),
    getLocalPath: () => { localPathCalls++; return 'C:/SyncRoot/unknown.jpg'; },
    isPlaceholder: async () => null,
    readLocalImage: async () => { readCalls++; return pngBytes(); },
  });
  assert.deepEqual(await instance.get('unknown.jpg'), { ok: false, reason: 'not-cached' });
  assert.equal(localPathCalls, 1);
  assert.equal(readCalls, 0);
});

test('local normal small image keeps preview; arbitrary/oversized content falls back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-thumb-'));
  const imagePath = path.join(dir, 'small.png');
  fs.writeFileSync(imagePath, pngBytes());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { instance } = service({
    getTelegram: () => null,
    getLocalPath: (rel) => path.join(dir, rel),
    isPlaceholder: async () => false,
  });
  assert.match((await instance.get('small.png')).dataUrl, /^data:image\/png;base64,/);
  assert.ok(MAX_THUMBNAIL_BYTES > pngBytes().length);
  const hugePath = path.join(dir, 'huge.png');
  fs.writeFileSync(hugePath, Buffer.alloc(MAX_THUMBNAIL_BYTES + 1, 0));
  assert.deepEqual(await instance.get('huge.png'), { ok: false, reason: 'unsupported' });
});

test('malformed remote thumbnail is rejected without fallback to original or download', async () => {
  let localPathCalls = 0;
  const { instance } = service({
    getTelegram: () => ({ async getCachedThumbnail() { return { data: Buffer.from('not image'), mime: 'image/jpeg' }; } }),
    getLocalPath: () => { localPathCalls++; return null; },
  });
  assert.deepEqual(await instance.get('doc.pdf'), { ok: false, reason: 'not-cached' });
  assert.equal(localPathCalls, 1);
});

test('Telegram metadata fetch is coalesced; cancel stops one waiter but documents GramJS request continues', async () => {
  let resolveMessage;
  let getMessagesCalls = 0;
  const storage = Object.create(TelegramStorage.prototype);
  storage._msgCache = new Map();
  storage.tuning = { msgCacheTtlMs: 10_000 };
  storage._peerFor = () => ({});
  storage.client = {
    async getMessages() {
      getMessagesCalls++;
      return new Promise((resolve) => { resolveMessage = resolve; });
    },
  };
  const part = { msgId: 77, chat: { type: 'channel', id: 'thumb-test' } };
  const firstController = new AbortController();
  const first = storage.getCachedThumbnail(part, firstController.signal);
  const second = storage.getCachedThumbnail(part);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getMessagesCalls, 1, 'concurrent metadata calls should share one GramJS request');
  firstController.abort();
  assert.equal(await first, null, 'cancel should release the cancelled waiter');
  const cachedSize = new Api.PhotoCachedSize({ type: 's', bytes: pngBytes(), w: 1, h: 1 });
  const message = { id: 77, media: { photo: { sizes: [cachedSize] } } };
  resolveMessage([message]);
  const result = await second;
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(result.data, pngBytes());
  assert.equal(getMessagesCalls, 1);
});

test('cancelled request does not return stale cached remote result', async () => {
  const controller = new AbortController();
  const { instance } = service({
    getTelegram: () => ({ async getCachedThumbnail(_part, signal) {
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
    } }),
  });
  const pending = instance.get('slow.png', controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: 'cancelled' });
});

test('TTL nao desliza no acerto: fonte local alterada com indice intacto vence na janela absoluta de 30min', async () => {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    let localBytes = pngBytes();
    const { instance } = service({
      getTelegram: () => null,
      getLocalPath: () => 'C:/SyncRoot/small.png',
      isPlaceholder: async () => false,
      readLocalImage: async () => localBytes,
    });
    const first = await instance.get('small.png');
    assert.equal(first.ok, true);
    const v1 = first.dataUrl;
    // Arquivo local muda por fora; o no do indice continua identico.
    localBytes = Buffer.from(pngBytes());
    localBytes[localBytes.length - 1] = 99;
    const v2 = 'data:image/png;base64,' + localBytes.toString('base64');
    now += 29 * 60 * 1000;
    const withinWindow = await instance.get('small.png');
    assert.equal(withinWindow.dataUrl, v1, 'dentro da janela absoluta o cache ainda serve');
    now += 2 * 60 * 1000;
    const afterWindow = await instance.get('small.png');
    assert.equal(afterWindow.dataUrl, v2, 'apos 30min da gravacao o hit nao pode servir a versao velha (TTL nao desliza)');
  } finally {
    Date.now = realNow;
  }
});

test('thumbnailVersion coage size/mtime/parts para String: representacao tipada nao muda a chave', () => {
  const numeric = {
    size: 100, mtime: 200, fileId: 'f1',
    parts: [{ msgId: 9, size: 12, encSize: 13, thumb: 's', chat: { type: 'channel', id: 5, hash: 6 } }],
  };
  const typed = {
    size: '100', mtime: '200', fileId: 'f1',
    parts: [{ msgId: '9', size: '12', encSize: '13', thumb: 's', chat: { type: 'channel', id: '5', hash: '6' } }],
  };
  assert.equal(thumbnailVersion(typed), thumbnailVersion(numeric));
});
