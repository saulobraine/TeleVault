'use strict';
// Follow-up do frame de progresso (Watchtower): PUT condicionado (Expect)
// que perde a corrida CAS fechava com ': progress conflict' — o bridge só
// reconhece ': progress error', então o frame virava progresso genérico e
// o 200-provisório resolvia SUCESSO sem commit. Correção: o bridge rejeita
// o frame conflict nomeado como EINDEXVERSIONCONFLICT (mesmo code do 412
// real em assertOk) — sync-bridge/sync-headless tratam esse code. Junto:
// parsing com buffer de cauda (frame partido entre chunks não escapa).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

function createFakeStorage() {
  let nextMsgId = 1;
  const messages = new Map();
  return {
    messages,
    async uploadFile(localPath, _d, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      const msgId = nextMsgId++;
      messages.set(msgId, data);
      return { msgId, size: data.length };
    },
    async deleteMessages(ids) { for (const id of ids) messages.delete(id); },
  };
}

async function makeServer(t, storage) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cas-frame-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x44), getVaultEpoch: () => 1, getPartSizeMib: () => 1,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  return { srv, port, idx, dir };
}

function httpPut(port, route, body, headers) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: route, method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': body.length, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (err) => resolve({ error: err }));
    req.end(body);
  });
}

test('CAS perdido com Expect: bridge rejeita EINDEXVERSIONCONFLICT, nunca sucesso fantasma', async (t) => {
  const { indexNodeVersionToken } = require('../src/index-store/version');
  const storage = createFakeStorage();
  const { port, idx } = await makeServer(t, storage);

  // Cria o arquivo (commit 1) p/ ter versão no índice.
  const body1 = crypto.randomBytes(1024);
  const first = await httpPut(port, '/cond.bin', body1, {});
  assert.equal(first.status, 201, JSON.stringify(first));
  const nodeAfterFirst = idx.get('/cond.bin');
  assert.ok(nodeAfterFirst, 'commit 1 no indice');
  const currentToken = indexNodeVersionToken(nodeAfterFirst);
  assert.match(currentToken, /^tv1:[0-9a-f]{64}$/);

  // Corrida CAS real: o storage fake comita OUTRA versão do mesmo path no
  // meio do upload (escritor concorrente). O 1o CAS (entrada) passa com o
  // token atual; o 2o CAS (commit, stream aberto) falha -> frame conflict.
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cas-root-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const file = path.join(root, 'cond.bin');
  fs.writeFileSync(file, crypto.randomBytes(2 * 1024 * 1024 + 512));

  const bridge = new CfApiRemoteBridge({
    syncRootPath: root, baseUrl: `http://127.0.0.1:${port}`, token: 'tok',
    send: async () => ({ ok: true }), log: () => {}, idleTimeoutMs: 120, backstopMs: 8000,
  });

  const origUpload = storage.uploadFile.bind(storage);
  let raced = false;
  storage.uploadFile = async (...args) => {
    const res = await origUpload(...args);
    if (!raced) {
      raced = true;
      idx.putFile('/cond.bin', {
        size: 999, parts: [{ msgId: 424242, size: 999 }], fileId: 'concorrente-wins',
        wrappedKey: nodeAfterFirst.wrappedKey, mtime: Date.now(),
      });
    }
    return res;
  };
  await assert.rejects(
    () => bridge.uploadFile(file, { expectedIndexVersion: currentToken }),
    (err) => {
      assert.equal(err.code, 'EINDEXVERSIONCONFLICT', `code=${err.code} msg=${err.message}`);
      assert.match(err.message, /412|versão|conflito/i);
      return true;
    },
  );
});

test('frame partido entre chunks nao escapa: conflict em 2 writes rejeita nomeado', async (t) => {
  // Servidor fake que emite o stream de progresso e parte o frame no meio.
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(': progress part:0/3\n');
      await new Promise((r) => setTimeout(r, 30));
      // Frame de erro partido entre dois writes.
      res.write(': progress err');
      await new Promise((r) => setTimeout(r, 30));
      res.end('or EINDEXVERSIONCONFLICT CAS perdido\n');
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { fake.closeAllConnections(); fake.close(r); }));
  const port = fake.address().port;

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cas-split-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const file = path.join(root, 'split.bin');
  fs.writeFileSync(file, Buffer.alloc(4096, 9));

  const bridge = new CfApiRemoteBridge({
    syncRootPath: root, baseUrl: `http://127.0.0.1:${port}`, token: 'tok',
    send: async () => ({ ok: true }), log: () => {}, idleTimeoutMs: 120, backstopMs: 8000,
  });
  await assert.rejects(
    () => bridge.uploadFile(file),
    (err) => {
      assert.match(err.message, /EINDEXVERSIONCONFLICT|CAS perdido/);
      return true;
    },
  );
});
