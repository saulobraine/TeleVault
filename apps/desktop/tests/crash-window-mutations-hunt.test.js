'use strict';

// Crash-window hunt round 2 (Marlowe): mutation handlers (DELETE/MOVE/COPY)
// remove from the index and delete orphan parts WITHOUT journaling first.
// A crash (or delete failure) in that window leaks the removed parts with no
// local witness — unlike PUT, which now pre-journals. TEMP + fakes only;
// real DriveServer on loopback, fake storage, temp dirs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { DriveServer } = require('../src/webdav/server');
const { IndexStore } = require('../src/index-store');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function request(port, method, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method, headers: { Authorization: 'Bearer tok', ...headers } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); },
    );
    req.on('error', reject);
    req.end();
  });
}

async function makeServer(t, { failDelete = false } = {}) {
  const dir = tempDir(t, 'tv-crashmut-');
  const idx = new IndexStore(path.join(dir, 'index.json'));
  idx.load();
  idx.putFile('/doc.bin', {
    size: 7,
    parts: [
      { msgId: 501, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
      { msgId: 502, size: 7, chat: { type: 'channel', id: 7 }, dono: true },
    ],
    fileId: 'f501',
    wrappedKey: { v: 1, iv: '', tag: '', ct: '' },
  });
  const deleted = [];
  const logs = [];
  const storage = {
    async deleteMessages(ids) {
      if (failDelete) throw new Error('telegram-down');
      deleted.push(...ids);
    },
    async uploadFile() { throw new Error('unused'); },
    async readRange() { throw new Error('unused'); },
  };
  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(dir, 'checkpoints'),
    token: 'tok',
    log: (...a) => logs.push(a.join(' ')),
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  return { srv, idx, dir, deleted, logs, port, checkpointDir: path.join(dir, 'checkpoints') };
}

test('DELETE com falha de delecao: partes removidas ficam jornalizadas para reap', async (t) => {
  const env = await makeServer(t, { failDelete: true });
  const status = await request(env.port, 'DELETE', '/doc.bin');
  assert.equal(status, 204);
  const journaled = (await new OrphanDeleteJournal(env.checkpointDir).load()).map((p) => p.msgId).sort((a, b) => a - b);
  assert.deepEqual(journaled, [501, 502], 'DELETE deve jornalizar antes de deletar: falha de delecao nao pode sumir sem testemunha');
});

test('DELETE feliz: partes deletadas saem do journal', async (t) => {
  const env = await makeServer(t);
  const status = await request(env.port, 'DELETE', '/doc.bin');
  assert.equal(status, 204);
  assert.deepEqual([...env.deleted].sort((a, b) => a - b), [501, 502]);
  assert.deepEqual(await new OrphanDeleteJournal(env.checkpointDir).load(), [], 'sucesso limpa a intent');
});

test('MOVE sobrescrevendo destino com falha de delecao: partes do destino ficam jornalizadas', async (t) => {
  const env = await makeServer(t, { failDelete: true });
  env.idx.putFile('/src.bin', {
    size: 7,
    parts: [{ msgId: 601, size: 7, chat: { type: 'channel', id: 7 }, dono: true }],
    fileId: 'f601',
    wrappedKey: { v: 1, iv: '', tag: '', ct: '' },
  });
  const status = await request(env.port, 'MOVE', '/src.bin', { Destination: '/doc.bin', Overwrite: 'T' });
  assert.ok(status === 204 || status === 201, `MOVE respondeu ${status}`);
  const journaled = (await new OrphanDeleteJournal(env.checkpointDir).load()).map((p) => p.msgId).sort((a, b) => a - b);
  assert.ok(journaled.includes(501) && journaled.includes(502), `partes do destino sobrescrito jornalizadas (ids=${JSON.stringify(journaled)})`);
  assert.ok(!journaled.includes(601), 'parte movida (viva no destino) nunca e intent de delecao');
});
