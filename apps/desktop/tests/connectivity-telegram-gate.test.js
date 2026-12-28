'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TelegramStorage } = require('../src/telegram');

function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error('timeout waiting for gate'));
      setTimeout(check, 5);
    };
    check();
  });
}

test('TelegramStorage uploadFile uses the global connectivity gate when no per-transfer gate is supplied', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-connectivity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'index.bin');
  fs.writeFileSync(filePath, Buffer.from('payload'));
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'test', log() {} });
  tg.peer = {};
  let release;
  let gateEntered = false;
  let uploads = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  tg.setConnectivityGate(async () => { gateEntered = true; await gate; });
  const owner = { id: 'primary', name: 'Principal', isPrimary: true, client: {}, pool: { laneCount: 1 } };
  tg._botPoolFor = () => ({ acquireEntry: async () => owner, releaseEntry() {}, acquirePrimaryEntry: () => owner });
  tg._tryParallelUpload = async () => ({ id: 'uploaded-handle', size: 7 });
  tg._sendMedia = async () => { uploads += 1; return { id: 42 }; };
  const pending = tg.uploadFile(filePath, 'index.bin', 'caption');
  await waitFor(() => gateEntered);
  assert.equal(uploads, 0, 'nenhuma mídia é publicada enquanto offline');
  release();
  const result = await pending;
  assert.equal(result.msgId, 42);
  assert.equal(uploads, 1);
});

test('TelegramStorage file chunk reads use the global connectivity gate before contacting Telegram', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'test', log() {} });
  let release;
  let gateEntered = false;
  let requests = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  tg.setConnectivityGate(async () => { gateEntered = true; await gate; });
  tg._getMessage = async () => { requests += 1; return {}; };
  tg._fileLocation = () => ({ dcId: 2, loc: {} });
  tg._downloadLimiterFor = () => ({ run: (fn) => fn(), byteBucket: { consume: async () => {} }, notifySuccess() {}, notifyFlood() {} });
  tg.client = { getSender: async () => ({}), invokeWithSender: async () => ({ bytes: Buffer.from('chunk') }) };
  const pending = tg._getChunk({ msgId: 8 }, 0, { dcId: 2 });
  await waitFor(() => gateEntered);
  assert.equal(requests, 0, 'nenhuma leitura remota enquanto offline');
  release();
  const bytes = await pending;
  assert.equal(bytes.toString(), 'chunk');
  assert.equal(requests, 1);
});

test('Telegram reader applies bounded network backoff and then waits for the connectivity gate', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'test', log() {} });
  let release;
  let gateEntered = false;
  const gate = new Promise((resolve) => { release = resolve; });
  tg.setConnectivityGate(async () => { gateEntered = true; await gate; });
  const pending = tg._handleChunkError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 0, {});
  await waitFor(() => gateEntered);
  release();
  await pending;
});

test('TelegramStorage propagates isCancelled into the connectivity gate for uploadFile, _getChunk and _handleChunkError', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-conn-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'item.bin');
  fs.writeFileSync(filePath, Buffer.from('abc'));
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'test', log() {} });
  const received = [];
  const cancelToken = Object.assign(() => false, { onCancel: () => () => {} });
  tg.setConnectivityGate(async (isCancelled) => { received.push(isCancelled); });
  const owner = { id: 'primary', name: 'Principal', isPrimary: true, client: {}, pool: { laneCount: 1 } };
  tg._botPoolFor = () => ({ acquireEntry: async () => owner, releaseEntry() {}, acquirePrimaryEntry: () => owner });
  tg._tryParallelUpload = async () => ({ id: 'h', size: 3 });
  tg._sendMedia = async () => ({ id: 9 });
  tg._getMessage = async () => ({});
  tg._fileLocation = () => ({ dcId: 2, loc: {} });
  tg._downloadLimiterFor = () => ({ run: (fn) => fn(), byteBucket: { consume: async () => {} }, notifySuccess() {}, notifyFlood() {} });
  tg.client = { getSender: async () => ({}), invokeWithSender: async () => ({ bytes: Buffer.from('ok') }) };

  await tg.uploadFile(filePath, 'item.bin', '', undefined, undefined, cancelToken);
  await tg._getChunk({ msgId: 1 }, 0, { dcId: 2 }, cancelToken);
  await tg._handleChunkError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 0, {}, cancelToken);
  assert.ok(received.length >= 4);
  for (const token of received) assert.equal(token, cancelToken);
});
