'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Engine } = require('../src/engine');

function httpReq(port, token, method, filePath, body) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) headers['Content-Length'] = body.length;
    const req = http.request({ hostname: '127.0.0.1', port, path: filePath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

test('upload concluído reconcilia transfersSimultaneas com a opção salva e entra no histórico', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-hist-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  let emissions = 0;
  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { transfersSimultaneas: 3 },
    onState: () => { emissions++; },
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine.vaultConfigurar({ password: 'senha-teste' });
  await engine._startServer();

  const blobs = new Map();
  let nextMsg = 1;
  engine.server.storage = {
    async uploadFile(localPath, _name, _cap, onProgress) {
      const fs = require('fs');
      const buf = fs.readFileSync(localPath);
      if (onProgress) onProgress(0.5);
      await new Promise((r) => setTimeout(r, 1150));
      if (onProgress) onProgress(1);
      const msgId = nextMsg++;
      blobs.set(msgId, buf);
      return { msgId, size: buf.length };
    },
    async *readRange(part, s, e) {
      const buf = blobs.get(part.msgId);
      yield buf.subarray(s, e + 1);
    },
    async deleteMessages() {},
  };

  engine.index.mkdirp('/Pasta/Subpasta');
  emissions = 0;
  engine.server.setMaxUploads(1);
  let activePathDuringUpload = null;
  const origEmit = engine.onState;
  engine.onState = (s) => {
    origEmit(s);
    const up = (s.activity || []).find((a) => a.type === 'enviando');
    if (up) activePathDuringUpload = up.path;
  };
  const putRes = await httpReq(engine.server.port, engine.token, 'PUT', '/Pasta/Subpasta/arquivo.bin', Buffer.from('conteudo-teste-123'));
  assert.equal(putRes.status, 201);
  assert.equal(engine.server.maxUploads, 3, 'conclusao do upload deve reconciliar o limite com a opcao salva');
  assert.ok(emissions >= 2, `esperava >= 2 emissões (início + tick 1s/fim), obteve ${emissions}`);
  assert.equal(activePathDuringUpload, '/Pasta/Subpasta/arquivo.bin');

  const st1 = engine.state();
  assert.equal(st1.activity.length, 0);
  assert.equal(st1.transferHistory.length, 1);
  assert.equal(st1.transferHistory[0].type, 'concluído');
  assert.equal(st1.transferHistory[0].direction, 'upload');
  assert.equal(st1.transferHistory[0].name, 'arquivo.bin');
  assert.equal(st1.transferHistory[0].path, '/Pasta/Subpasta/arquivo.bin');
  assert.ok(st1.transferHistory[0].total > 0);
  assert.ok(typeof st1.telemetry.transferSpeedBps === 'number');

  const getRes = await httpReq(engine.server.port, engine.token, 'GET', '/Pasta/Subpasta/arquivo.bin');
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.length, Buffer.byteLength('conteudo-teste-123'));

  const st2 = engine.state();
  assert.equal(st2.transferHistory.length, 2);
  assert.equal(st2.transferHistory[1].direction, 'download');
  assert.equal(st2.transferHistory[1].name, 'arquivo.bin');
  assert.equal(st2.transferHistory[1].path, '/Pasta/Subpasta/arquivo.bin');
});

test('estado enviado à renderer inclui mais de 50 transferências do histórico da sessão', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-hist-cap-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({ dataDir: dir, rclonePath: path.join(dir, 'rclone.exe') });
  t.after(async () => { await engine.shutdown().catch(() => {}); });
  engine._transferHistory = Array.from({ length: 75 }, (_, i) => ({
    id: `transfer-${i + 1}`,
    name: `arquivo-${i + 1}.bin`,
    direction: 'upload',
  }));

  const state = engine.state();
  assert.equal(state.transferHistory.length, 75);
  assert.equal(state.transferHistory[0].id, 'transfer-1');
  assert.equal(state.transferHistory[74].id, 'transfer-75');
});

test('telemetry expõe pendingSyncCount (vfsMeta dirty + fila) e queuedUploads de forma assíncrona', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-pend-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const { mkdir, writeFile } = require('node:fs/promises');
  const vfsDir = path.join(dir, 'cache', 'vfsMeta', '\uFF1Awebdav{TEST1}');
  await mkdir(vfsDir, { recursive: true });
  await writeFile(path.join(vfsDir, 'a.json'), JSON.stringify({ Dirty: true }));
  await writeFile(path.join(vfsDir, 'b.json'), JSON.stringify({ Dirty: true }));
  await writeFile(path.join(vfsDir, 'c.json'), JSON.stringify({ Dirty: false }));

  const engine = new Engine({ dataDir: dir, rclonePath: path.join(dir, 'rclone.exe'), config: { transfersSimultaneas: 1 } });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine.vaultConfigurar({ password: 'senha-teste' });
  await engine._startServer();

  // Dispara o scan assíncrono e aguarda completar
  engine.state();
  await new Promise((r) => setTimeout(r, 150));
  const stVfs = engine.state();
  assert.equal(stVfs.telemetry.pendingSyncCount, 2);
  assert.equal(stVfs.telemetry.queuedUploads, 0);

  // Simula 3 uploads simultâneos com maxUploads=1 (1 ativo + 2 na fila = 3 > 2 do vfsMeta)
  let releaseAll;
  const barrier = new Promise((r) => { releaseAll = r; });
  let msgId = 1;
  engine.server.storage = {
    async uploadFile() { await barrier; return { msgId: msgId++, size: 1 }; },
    async deleteMessages() {},
  };
  const reqs = [1, 2, 3].map((i) => httpReq(engine.server.port, engine.token, 'PUT', `/q${i}.bin`, Buffer.from('x')));
  try {
    // Poll until the queue settles instead of a fixed 80ms window, and release
    // the barrier even when an assertion fails so the file process can exit.
    const queueDeadline = Date.now() + 5000;
    let stQueue = engine.state();
    while ((stQueue.telemetry.queuedUploads !== 2 || stQueue.telemetry.pendingSyncCount !== 3) && Date.now() < queueDeadline) {
      await new Promise((r) => setTimeout(r, 10));
      stQueue = engine.state();
    }
    assert.equal(stQueue.telemetry.queuedUploads, 2, 'dois uploads devem estar na fila do pool');
    assert.equal(stQueue.telemetry.pendingSyncCount, 3);
  } finally {
    releaseAll();
  }
  await Promise.all(reqs);
});
