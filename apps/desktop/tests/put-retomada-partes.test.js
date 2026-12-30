'use strict';
// ITEM 1 — "não quero que sejam apagadas mais as partes que já estão upadas".
// Um PUT interrompido (cancelamento do cliente) com 10 de 20 partes enviadas
// NÃO pode apagar essas 10 nem descartar o checkpoint: a próxima tentativa
// retoma da 11ª parte. handlePut real sobre um DriveServer real com storage
// fake; req/res falsos (sem socket, sem rede, sem Telegram, sem Electron).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DriveServer } = require('../src/webdav');
const { handlePut } = require('../src/webdav/put');
const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');

const PART_SIZE_MIB = 1;
const PLAIN_PART_BYTES = 1024 * 1024;
const TOTAL_PARTS = 20;
const BODY = Buffer.alloc(TOTAL_PARTS * PLAIN_PART_BYTES, 0x5a);
const TARGET = '/grande.bin';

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

function partIndexOfName(name) {
  const match = /\.p(\d+)\.bin$/.exec(String(name || ''));
  return match ? Number(match[1]) : -1;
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
  const emit = () => {
    const chunk = body.length > 64 * 1024 ? body.subarray(0, 64 * 1024) : body;
    let offset = 0;
    const pump = () => {
      if (req.destroyed) return;
      if (offset >= body.length) {
        req.complete = true;
        req.emit('end');
        return;
      }
      const slice = body.subarray(offset, Math.min(offset + chunk.length, body.length));
      offset += slice.length;
      req.emit('data', slice);
      setImmediate(pump);
    };
    setImmediate(pump);
  };
  emit();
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

function makeServer(t, { storage, checkpointDir, dir }) {
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir,
    token: null,
    maxUploads: 1,
    getMasterKey: () => Buffer.alloc(32, 9),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => PART_SIZE_MIB,
    log: () => {},
  });
  t.after(async () => { await server.close().catch(() => {}); });
  return { server, index };
}

function makeRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-retomada-'));
  t.after(() => rmWithRetry(dir));
  return dir;
}

test('PUT interrompido com 10 de 20 partes retoma da 11a parte e nao reenvia as 10 primeiras', async (t) => {
  const dir = makeRoot(t);
  const checkpointDir = path.join(dir, 'checkpoints');
  const uploadedFirst = [];
  const deletedFirst = [];
  const first = makeServer(t, {
    checkpointDir,
    dir: path.join(dir, 'a'),
    storage: {
      async uploadFile(_filePath, name) {
        const partIndex = partIndexOfName(name);
        if (partIndex >= 10) {
          // Cliente interrompe com 10 partes já aceitas pelo Telegram.
          const tracker = [...first.server.active.values()].find((item) => item.path === TARGET);
          if (tracker) first.server.cancelTransfer(tracker.id);
          throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
        }
        uploadedFirst.push(partIndex);
        return { msgId: 100 + partIndex, size: PLAIN_PART_BYTES };
      },
      async deleteMessages(ids) { deletedFirst.push(...ids); },
    },
  });
  fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
  await handlePut(first.server, makeRequest(BODY), makeResponse(), TARGET).catch(() => {});

  assert.deepEqual(uploadedFirst, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 'as 10 primeiras partes subiram no primeiro PUT');
  assert.deepEqual(deletedFirst, [], 'parte já enviada nunca é apagada por um PUT interrompido');
  const checkpoint = await new UploadCheckpointStore(checkpointDir).load(TARGET);
  assert.ok(checkpoint, 'checkpoint das 10 partes precisa sobreviver ao cancelamento');
  assert.equal(checkpoint.parts.length, 10, 'checkpoint guarda as 10 partes já enviadas');

  // Retentativa do mesmo arquivo (mesmo conteúdo), storage saudável.
  const uploadedRetry = [];
  const retry = makeServer(t, {
    checkpointDir,
    dir: path.join(dir, 'b'),
    storage: {
      async uploadFile(_filePath, name) {
        const partIndex = partIndexOfName(name);
        uploadedRetry.push(partIndex);
        return { msgId: 200 + partIndex, size: PLAIN_PART_BYTES };
      },
      async deleteMessages() {},
    },
  });
  fs.mkdirSync(path.join(dir, 'b'), { recursive: true });
  const result = makeResponse();
  await handlePut(retry.server, makeRequest(BODY), result, TARGET);

  assert.equal(result.status, 201, `retentativa deve publicar (status=${result.status})`);
  assert.deepEqual(uploadedRetry, [10, 11, 12, 13, 14, 15, 16, 17, 18, 19], 'retomada envia só da 11ª parte em diante');
  const node = retry.index.get(TARGET);
  assert.equal(node.parts.length, TOTAL_PARTS, 'arquivo commitado tem as 20 partes');
  assert.deepEqual(node.parts.slice(0, 10).map((part) => part.msgId), [100, 101, 102, 103, 104, 105, 106, 107, 108, 109], 'as 10 primeiras partes são as do primeiro PUT');
});
