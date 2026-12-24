'use strict';
// ITEM 2 (A2, Watchtower) — as partes da versão anterior de um arquivo só podem
// ser apagadas no Telegram DEPOIS que o índice foi publicado no canal. Antes
// disso elas ficam num journal de "pendente de publicação" que a varredura de
// boot NÃO toca (sem publicação confirmada, apagar deixaria o índice remoto
// apontando para mensagens inexistentes). handlePut real + DriveServer real,
// storage fake, sem socket/rede/Telegram/Electron.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DriveServer } = require('../src/webdav');
const { handlePut } = require('../src/webdav/put');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
const { IndexStore } = require('../src/index-store');

const TARGET = '/doc.bin';
const CHAT = { type: 'channel', id: 7, hash: 'h' };
const OLD_PARTS = [
  { msgId: 1, size: 7, encSize: 7, chat: CHAT, dono: true },
  { msgId: 2, size: 7, encSize: 7, chat: CHAT, dono: true },
];

async function rmWithRetry(dir) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function makeRequest(body) {
  const req = new EventEmitter();
  req.url = TARGET;
  req.headers = { 'content-length': String(body.length) };
  req.destroyed = false;
  req.aborted = false;
  req.complete = false;
  req.socket = null;
  req.pause = () => {};
  req.resume = () => {};
  req.destroy = () => { req.destroyed = true; };
  setImmediate(() => {
    req.emit('data', body);
    req.complete = true;
    req.emit('end');
  });
  return req;
}

function makeResponse() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.headersSent = false;
  res.writeHead = (status) => { res.status = status; res.headersSent = true; };
  res.write = () => true;
  res.end = (body) => { res.body = body; res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function buildEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-publicacao-'));
  t.after(() => rmWithRetry(dir));
  const checkpointDir = path.join(dir, 'checkpoints');
  const index = new IndexStore(path.join(dir, 'indice.json'));
  index.putFile(TARGET, { size: 7, parts: OLD_PARTS, fileId: 'old-file', wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' } });
  const deleted = [];
  let nextMsgId = 100;
  const storage = {
    async uploadFile() { nextMsgId += 1; return { msgId: nextMsgId, size: 7 }; },
    async deleteMessages(ids, chat) {
      deleted.push({ ids: [...ids], chat: chat || null });
    },
  };
  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir,
    token: null,
    maxUploads: 1,
    getMasterKey: () => Buffer.alloc(32, 5),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    log: () => {},
  });
  t.after(async () => { await server.close().catch(() => {}); });
  return { server, index, dir, checkpointDir, deleted, newParts: () => index.get(TARGET).parts };
}

test('sem publicacao confirmada as partes antigas NAO sao apagadas e as novas ficam recuperaveis', async (t) => {
  const env = buildEnv(t);
  const res = makeResponse();
  await handlePut(env.server, makeRequest(Buffer.alloc(7, 0x41)), res, TARGET);
  assert.equal(res.status, 204, 'PUT de substituição deve commitar');

  const node = env.index.get(TARGET);
  assert.equal(node.parts.length, 1, 'índice local aponta para a parte nova');
  assert.notEqual(node.parts[0].msgId, 1);
  assert.deepEqual(env.deleted, [], 'as mensagens da versão anterior continuam no Telegram até o índice ser publicado');

  // A varredura de boot não pode tratar estas partes como órfãs comuns.
  await env.server.sweepOrphanDeletes();
  assert.deepEqual(env.deleted, [], 'varredura de boot não apaga partes que esperam publicação');

  const pending = await new OrphanDeleteJournal(env.checkpointDir, null, { fileName: 'orphan-deletes-pending.json' }).load();
  assert.deepEqual(pending.map((part) => part.msgId).sort((a, b) => a - b), [1, 2], 'partes antigas ficam no journal de pendência de publicação');
});

test('apos a publicacao do indice confirmada as partes antigas sao apagadas', async (t) => {
  const env = buildEnv(t);
  const res = makeResponse();
  await handlePut(env.server, makeRequest(Buffer.alloc(7, 0x41)), res, TARGET);
  assert.equal(res.status, 204);
  assert.deepEqual(env.deleted, []);

  await env.server.confirmIndexPublication();

  assert.deepEqual(env.deleted.map((call) => call.ids).flat(), [1, 2], 'publicação confirmada libera a deleção das partes antigas');
  const pending = await new OrphanDeleteJournal(env.checkpointDir, null, { fileName: 'orphan-deletes-pending.json' }).load();
  assert.deepEqual(pending, [], 'journal de pendência fica vazio depois da deleção');
});

test('pendingPublicationTags e fail-closed: journal de pendencia ilegivel devolve null (varredura nao apaga)', async () => {
  const { pendingPublicationTags } = require('../src/webdav/publication-deletes');
  // Sem checkpointDir/tmpDir o journal nao pode ser resolvido nem lido.
  const unreadableCtx = { log: () => {} };
  assert.equal(await pendingPublicationTags(unreadableCtx), null, 'ilegivel = null (nunca Set vazio fail-open)');
});
