'use strict';
/**
 * §16 under a long in-flight download (extends idle-regimes-contract).
 * Download side has NO total backstop (ponytail in download.ts): the per-chunk
 * idle watchdog (nextWithIdle) is the only clock. Two regimes must hold:
 *  L1 slow-but-progressing: chunks sustained under the idle window for a total
 *     duration MANY times the window -> completes intact, never killed by idle.
 *  L2 stall-mid-flight: chunks, then silence -> dies by the NAMED idle
 *     (EDLIDLE / sem progresso), partial bytes discarded, NO completion event,
 *     NO phantom success, tracker untracked exactly once.
 * TEMP+fakes: loopback DriveServer real, IndexStore em TEMP, storage fake.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
const CHUNK = Buffer.alloc(16 * 1024, 0x6c);

async function setup(t, readRange, idleMs, size = 1024 * 1024) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-idle-long-'));
  const index = new IndexStore(path.join(dir, 'i.json'));
  index.putFile('/big.bin', { size, parts: [{ msgId: 9, size }], fileId: 'f1', wrappedKey: null, mtime: Date.now() });
  const storage = { readRange, async uploadFile() { return { msgId: 5, size: 1 }; }, async deleteMessages() {} };
  const logs = [];
  const completed = [];
  const server = new DriveServer({
    index, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    downloadIdleTimeoutMs: idleMs,
    getMasterKey: () => Buffer.alloc(32, 9), getVaultEpoch: () => 1,
    onTransferComplete: (ev) => completed.push(ev),
    log: (...a) => logs.push(a.join(' ')),
  });
  const untrackIds = [];
  const origUntrack = server._untrack.bind(server);
  server._untrack = (tr) => { untrackIds.push(tr.id); return origUntrack(tr); };
  const port = await server.start(0);
  t.after(async () => { await server.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, index, server, port, logs, completed, untrackIds };
}

function getAll(port, p) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const chunks = [];
    const req = http.get({ host: '127.0.0.1', port, path: p, headers: { Authorization: 'Bearer tok' } }, (res) => {
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ kind: 'end', status: res.statusCode, bytes: Buffer.concat(chunks), ms: Date.now() - t0 }));
      res.on('aborted', () => resolve({ kind: 'aborted', status: res.statusCode, bytes: Buffer.concat(chunks), ms: Date.now() - t0 }));
      res.on('error', (e) => resolve({ kind: 'res-error:' + e.code, status: res.statusCode, bytes: Buffer.concat(chunks), ms: Date.now() - t0 }));
    });
    req.on('error', (e) => resolve({ kind: 'req-error:' + (e.code || e.message), bytes: Buffer.concat(chunks), ms: Date.now() - t0 }));
    setTimeout(() => req.destroy(new Error('probe-timeout')), 8000);
  });
}

test('L1: progresso lento sustentado (>10x a janela idle) completa intacto, sem morte por idle', async (t) => {
  const WINDOW = 60, GAP = 45, N = 40; // 40x16KiB=640KiB; cada gap (45ms) < janela (60ms); total ~1.8s = 30 janelas
  async function* slow() {
    for (let i = 0; i < N; i++) { await sleep(GAP); yield CHUNK; }
  }
  const { server, port, logs, completed, untrackIds } = await setup(t, () => slow(), WINDOW, N * CHUNK.length);
  const r = await getAll(port, '/big.bin');
  console.log('L1:', r.kind, 'status', r.status, 'bytes', r.bytes.length, 'ms', r.ms);
  assert.equal(r.kind, 'end', 'completa, nao morre no meio');
  assert.equal(r.status, 200);
  assert.equal(r.bytes.length, N * CHUNK.length, 'todos os bytes, nenhum truncamento');
  assert.ok(r.ms > WINDOW * 15, `durou ${r.ms}ms >> janela de ${WINDOW}ms sem morrer por idle`);
  assert.equal(completed.length, 1, 'exatamente uma conclusao legitima');
  assert.equal(completed[0].type, 'concluído');
  assert.equal(server.active.size, 0, 'tracker limpo apos conclusao');
  assert.equal(untrackIds.length, 1, 'untrack 1x');
  assert.ok(!logs.join('\n').match(/sem progresso/), 'nenhum log de idle timeout');
});

test('L2: download que para no meio morre por EDLIDLE nomeado, sem concluir fantasma nem indexar parcial', async (t) => {
  const WINDOW = 250, HEAD = 5, GAP = 40;
  async function* stalls() {
    for (let i = 0; i < HEAD; i++) { await sleep(GAP); yield CHUNK; }
    await sleep(60000); // silencio para sempre apos 5 chunks
    yield CHUNK;
  }
  const { server, port, logs, completed, untrackIds } = await setup(t, () => stalls(), WINDOW);
  const r = await getAll(port, '/big.bin');
  console.log('L2:', r.kind, 'bytes', r.bytes.length, 'ms', r.ms, 'logs:', JSON.stringify(logs));
  assert.notEqual(r.kind, 'end', 'nao completa');
  assert.ok(r.ms < 4000, `morte bounded pelo idle (${r.ms}ms), nao hang`);
  assert.ok(r.bytes.length < HEAD * CHUNK.length + CHUNK.length, 'bytes parciais nao viram arquivo completo');
  assert.match(logs.join('\n'), /sem progresso.*idle timeout/, 'morte nomeada EDLIDLE no log do servidor');
  assert.equal(completed.length, 0, 'nenhum onTransferComplete (sem fantasma)');
  const dl = Date.now() + 3000;
  while (Date.now() < dl && server.active.size > 0) await sleep(10);
  assert.equal(server.active.size, 0, 'tracker limpo apos a morte');
  assert.equal(untrackIds.length, 1, 'untrack exatamente 1x');
});
