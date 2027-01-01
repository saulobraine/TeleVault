'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { Engine } = require('../src/engine');

// Termination hardening (familia ENOTEMPTY, molde ceiling/put-inflight):
// rm recursivo sob carga pode correr contra escrita assentando pos-teste;
// retry nomeado 3x so ENOTEMPTY|EBUSY|EPERM, backoff 50/100ms, erro final propaga.
async function rmWithRetry(dir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function putRequest(port, token, filePath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: filePath,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Length': body.length,
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('DriveServer respeita estritamente maxUploads e setMaxUploads dinâmico', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-conc-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();

  let currentActive = 0;
  let peakActive = 0;
  let nextMsgId = 1;
  let peakTracked = 0;

  const storage = {
    async uploadFile() {
      currentActive++;
      if (currentActive > peakActive) peakActive = currentActive;
      // Janela deliberada para que os PUTs concorrentes atravessem a fase
      // de admissão mesmo em runners Windows sob carga.
      await new Promise((r) => setTimeout(r, 180));
      currentActive--;
      return { msgId: nextMsgId++, size: 4 };
    },
    async deleteMessages() {},
  };

  const masterKey = Buffer.alloc(32, 7);
  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    maxUploads: 2,
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    onActivity: () => {
      const enviando = [...srv.active.values()].filter((a) => a.type === 'enviando').length;
      if (enviando > peakTracked) peakTracked = enviando;
    },
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  const codes = await Promise.all(
    [1, 2, 3, 4, 5].map((i) => putRequest(port, 'tok', `/f${i}.bin`, Buffer.from(`data-${i}`)))
  );
  assert.deepEqual(codes, [201, 201, 201, 201, 201]);
  assert.equal(peakActive, 2, 'envios simultâneos respeitam maxUploads');
  assert.equal(peakTracked, 5, 'redesenho P0: tracker unico visivel desde a admissao (aguardando-cripto/pausado); pico de ENVIO e o limitado');

  peakActive = 0;
  peakTracked = 0;
  srv.setMaxUploads(1);
  const codes2 = await Promise.all(
    [6, 7, 8].map((i) => putRequest(port, 'tok', `/f${i}.bin`, Buffer.from(`data-${i}`)))
  );
  assert.deepEqual(codes2, [201, 201, 201]);
  assert.equal(peakActive, 1);
  assert.equal(peakTracked, 3, 'redesenho: com limite 1 os 3 PUTs aparecem rastreados (1 enviando + demais aguardando/pausados)');
});

test('Engine propaga transfersSimultaneas para DriveServer.setMaxUploads', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-eng-conc-'));
  t.after(async () => { await rmWithRetry(dir); });

  const engine = new Engine({ dataDir: dir, rclonePath: path.join(dir, 'rclone.exe'), config: { transfersSimultaneas: 2 } });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine._startServer();
  assert.equal(engine.server.maxUploads, 2);

  engine.setTransfersSimultaneas(5);
  assert.equal(engine.server.maxUploads, 5);

  engine.saveOptions({ transfersSimultaneas: 1 });
  assert.equal(engine.server.maxUploads, 1);
});
