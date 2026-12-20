'use strict';
/**
 * Backstop total do download (R1): fonte que progride 1 chunk mínimo por
 * janela (< idle) para sempre rearma o idle indefinidamente — sob o
 * contrato antigo NENHUM relógio encerrava (provado em
 * download-backstop-probe.test.js: 10 janelas, sessão presa, sem erro).
 * Agora o teto total nomeável encerra (molde upload armCap/backstopMs):
 *
 *  T1 drip infinito com cap injetado curto -> morre pelo limite TOTAL
 *     nomeado (EDLTOTAL/'limite total'), tracker removido, sem fantasma.
 *  T2 download legítimo lento (C-P/L1: gap < janela, total >> janela,
 *     dentro do cap) -> completa intacto; o cap nunca dispara à toa.
 *  T3 fórmula: downloadBackstopTimeoutMs — override verbatim, piso de
 *     512KiB/s + graça 5min, teto 24h, piso de 1 janela idle.
 *  T4 stall silencioso segue morrendo pelo IDLE (não pelo total): os
 *     dois relógios coexistem sem se confundir.
 *
 * TEMP+fakes only; DriveServer real loopback; perfil temporário.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');
const {
  downloadBackstopTimeoutMs,
  DOWNLOAD_BACKSTOP_MIN_BPS,
  DOWNLOAD_BACKSTOP_GRACE_MS,
  DOWNLOAD_BACKSTOP_MAX_MS,
} = require('../src/webdav/download');

const IDLE_MS = 200;
const TINY = Buffer.alloc(64, 0x62);
const CHUNK = Buffer.alloc(16 * 1024, 0x62);
const SIZE = 1024 * 1024;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function setup(t, readRange, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dl-backstop-'));
  const index = new IndexStore(path.join(dir, 'i.json'));
  index.putFile('/part.bin', { size: SIZE, parts: [{ msgId: 9, size: SIZE }], fileId: 'f1', wrappedKey: null, mtime: Date.now() });
  const storage = { readRange, async uploadFile() { return { msgId: 5, size: 1 }; }, async deleteMessages() {} };
  const logs = [];
  const completed = [];
  const server = new DriveServer({
    index, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    downloadIdleTimeoutMs: IDLE_MS,
    getMasterKey: () => Buffer.alloc(32, 9), getVaultEpoch: () => 1,
    onTransferComplete: (ev) => completed.push(ev),
    log: (...a) => logs.push(a.join(' ')),
    ...extra,
  });
  const untrackIds = [];
  const origUntrack = server._untrack.bind(server);
  server._untrack = (tr) => { untrackIds.push(tr.id); return origUntrack(tr); };
  const port = await server.start(0);
  t.after(async () => { await server.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });
  return { server, port, logs, completed, untrackIds };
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
    req.setTimeout(0);
    setTimeout(() => req.destroy(new Error('probe-timeout')), 8000);
  });
}

test('T1: drip infinito morre pelo limite TOTAL nomeado (EDLTOTAL), sem tracker vazado', async (t) => {
  async function* drip() {
    for (;;) { await sleep(IDLE_MS / 2); yield TINY; }
  }
  const { server, port, logs, completed, untrackIds } = await setup(t, () => drip(), { downloadBackstopMs: 600 });
  const started = Date.now();
  const r = await getAll(port, '/part.bin');
  const elapsed = Date.now() - started;
  assert.notEqual(r.kind, 'end', 'nunca conclui como sucesso');
  assert.ok(elapsed >= 600 && elapsed < 4000, `cap disparou no teto injetado (${elapsed}ms), nao no idle`);
  assert.match(logs.join('\n') + ' ' + r.kind, /limite total|EDLTOTAL/, 'morte nomeada pelo total, nao pelo idle');
  assert.equal(completed.length, 0, 'sem conclusao fantasma');
  const dl = Date.now() + 3000;
  while (Date.now() < dl && server.active.size > 0) await sleep(10);
  assert.equal(server.active.size, 0, 'tracker limpo apos o cap');
  assert.equal(untrackIds.length, 1, 'untrack exatamente 1x');
});

test('T2: download lento legitimo dentro do cap completa intacto (cap nao dispara a toa)', async (t) => {
  async function* slow() {
    const total = SIZE / CHUNK.length;
    for (let i = 0; i < total; i++) { await sleep(90); yield CHUNK; }
  }
  // Cap default (fórmula): 1MiB a 512KiB/s = 2s + 5min graça >> ~5.8s do teste.
  const { server, port, logs, completed, untrackIds } = await setup(t, () => slow());
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning);
  process.on('warning', onWarning);
  let r;
  try {
    r = await getAll(port, '/part.bin');
  } finally {
    process.off('warning', onWarning);
  }
  assert.equal(
    warnings.some((warning) => warning.name === 'MaxListenersExceededWarning' && /close listeners/.test(warning.message)),
    false,
    'backpressure remove listeners de close apos cada drain',
  );
  assert.equal(r.kind, 'end', 'completa');
  assert.equal(r.status, 200);
  assert.equal(r.bytes.length, SIZE, 'todos os bytes');
  assert.equal(completed.length, 1, 'uma conclusao legitima');
  assert.equal(server.active.size, 0, 'tracker limpo');
  assert.equal(untrackIds.length, 1, 'untrack 1x');
  assert.doesNotMatch(logs.join('\n'), /limite total|sem progresso/, 'nenhum relogio disparou');
});

test('T3: formula do cap — override verbatim, piso 512KiB/s+graca, teto 24h, piso 1 janela', () => {
  assert.equal(DOWNLOAD_BACKSTOP_MIN_BPS, 512 * 1024);
  assert.equal(DOWNLOAD_BACKSTOP_GRACE_MS, 300_000);
  assert.equal(DOWNLOAD_BACKSTOP_MAX_MS, 24 * 60 * 60 * 1000);
  assert.equal(downloadBackstopTimeoutMs(1234, 1024 * 1024, 200), 1234, 'override vence verbatim');
  const mb1 = downloadBackstopTimeoutMs(undefined, 1024 * 1024, 120_000);
  assert.equal(mb1, Math.ceil((1024 * 1024) / (512 * 1024)) * 1000 + 300_000, '1MiB: 2s piso + 5min graca');
  assert.ok(downloadBackstopTimeoutMs(undefined, 100 * 1024 * 1024, 120_000) > mb1, 'cresce com o tamanho');
  // 4096 MiB a 512KiB/s = 8192s << 24h: o teto so morde em ranges absurdamente maiores.
  assert.ok(downloadBackstopTimeoutMs(undefined, 4096 * 1024 * 1024, 120_000) < DOWNLOAD_BACKSTOP_MAX_MS, '4GiB ainda nao bate o teto');
  assert.equal(downloadBackstopTimeoutMs(undefined, 64 * 1024 * 1024 * 1024, 120_000), DOWNLOAD_BACKSTOP_MAX_MS, 'teto de 1 dia');
  assert.equal(downloadBackstopTimeoutMs(undefined, 0, 120_000), 300_000, 'range vazio: graca pura');
  assert.ok(downloadBackstopTimeoutMs(undefined, 1, 5_000) >= 5_000, 'nunca menor que 1 janela idle');
});

test('T5: download aguarda reconexao antes de pedir a proxima parte remota', async (t) => {
  let releaseConnectivity;
  const connectivity = new Promise((resolve) => { releaseConnectivity = resolve; });
  let remoteReads = 0;
  let available = false;
  async function* source() { remoteReads += 1; yield Buffer.alloc(SIZE, 0x62); }
  const { port, server } = await setup(t, () => source(), { waitForConnectivity: () => connectivity, isConnectivityAvailable: () => available });
  const response = getAll(port, '/part.bin');
  await sleep(60);
  assert.equal(remoteReads, 0, 'nenhuma leitura remota enquanto offline');
  const tracker = [...server.active.values()][0];
  assert.equal(tracker.connectivityPaused, true, 'download expõe pausa de conectividade');
  available = true;
  releaseConnectivity();
  const result = await response;
  assert.equal(result.kind, 'end');
  assert.equal(result.bytes.length, SIZE);
  assert.equal(remoteReads, 1);
});

test('T4: stall silencioso continua morrendo pelo IDLE, nao pelo total', async (t) => {
  async function* stall() {
    yield CHUNK;
    await new Promise(() => {});
  }
  const { server, port, logs, completed, untrackIds } = await setup(t, () => stall(), { downloadBackstopMs: 30_000 });
  const started = Date.now();
  const r = await getAll(port, '/part.bin');
  assert.notEqual(r.kind, 'end');
  assert.ok(Date.now() - started < 4000, 'idle disparou bounded, nao esperou o total de 30s');
  assert.match(logs.join('\n'), /sem progresso.*idle timeout/, 'morte pelo idle nomeado');
  assert.equal(completed.length, 0);
  const dl = Date.now() + 3000;
  while (Date.now() < dl && server.active.size > 0) await sleep(10);
  assert.equal(server.active.size, 0);
  assert.equal(untrackIds.length, 1);
});
