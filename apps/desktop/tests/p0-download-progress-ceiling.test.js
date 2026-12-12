'use strict';
// Bloqueio do review do fix de progresso (Watchtower): o teto novo só dava
// ceiling=1 p/ 'enviando' — tracker 'baixando' caía no PREPARE_CEILING de
// 10% e o % do download ficava travado (set(500/1000) -> done=100). Download
// é entrega real por chunk (set após decrypt, antes do write do mesmo
// buffer): ceiling=1. Teste unitário do tracker + caminho real do GET.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createTracker } = require('../src/webdav/tracker');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');

function httpGet(port, route) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: route, headers: { Authorization: 'Bearer tok' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', (err) => resolve({ error: err }));
  });
}

test('download: tracker baixando set(500/1000) -> 50% (sem teto de preparacao)', () => {
  const active = new Map();
  const t = createTracker(active, () => {}, 'baixando', 'arq.bin', 1000, '/arq.bin');
  t.set(500);
  assert.equal(t.done, 500);
  assert.equal(Math.round((t.done / t.total) * 100), 50);
  t.set(1000);
  assert.equal(t.done, 1000);
});

// Retry único e nomeado para rm no Windows: handle de arquivo do GET pode
// ainda estar assentando quando o cleanup roda sob carga (ENOTEMPTY/EBUSY).
async function rmWithRetry(dir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

test('download: caminho real do GET sobe monotonicamente ate 100% so no fim', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-dlpct-'));
  t.after(async () => { await rmWithRetry(dir); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const payload = crypto.randomBytes(256 * 1024);
  idx.putFile('/dl.bin', { size: payload.length, parts: [{ msgId: 9, size: payload.length }], fileId: 'fdl', wrappedKey: null, mtime: Date.now() });

  const storage = {
    async *readRange() {
      // Entrega em 8 fatias com pausa: o % deve subir por fatia entregue.
      const step = Math.ceil(payload.length / 8);
      for (let off = 0; off < payload.length; off += step) {
        await new Promise((r) => setTimeout(r, 40));
        yield payload.subarray(off, Math.min(payload.length, off + step));
      }
    },
    async uploadFile() { return { msgId: 1, size: 0 }; },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x77), getVaultEpoch: () => 1, getPartSizeMib: () => 1,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  const samples = [];
  const sampler = setInterval(() => {
    for (const item of srv.active.values()) {
      if (item && item.type === 'baixando') samples.push({ done: item.done, total: item.total });
    }
  }, 15);
  t.after(() => clearInterval(sampler));

  const res = await httpGet(port, '/dl.bin');
  clearInterval(sampler);
  assert.equal(res.status, 200);
  assert.equal(Buffer.compare(res.body, payload), 0);
  assert.ok(samples.length > 0, 'sem amostras de download');
  for (let i = 1; i < samples.length; i++) {
    assert.ok(samples[i].done >= samples[i - 1].done, `nao monotono: ${JSON.stringify(samples)}`);
  }
  const mid = samples.filter((s) => s.done > 0 && s.done < s.total);
  assert.ok(mid.length > 0 && mid.some((s) => (s.done / s.total) > 0.1), `download nao passou de 10%: ${JSON.stringify(samples.slice(0, 10))}`);
});
