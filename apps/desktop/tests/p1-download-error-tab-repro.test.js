'use strict';
// P1: downloads aparecendo na aba de erros (transferencias).
// Reproducao: GET real via DriveServer loopback (padrao de
// p0-download-progress-ceiling.test.js) + classificacao do renderer
// (TransferHistoryTracker, padrao de transfers-tracker-errors.test.js).
// Cobre as DUAS direcoes:
//  - download CONCLUIDO nao entra em Erros nem sai de Concluidas;
//  - download com FALHA REAL entra em Erros (antes do fix, sem tracker.error
//    ele caia em Concluidas — o caminho inverso do sintoma).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

function loadRendererTracker() {
  const trackerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-tracker.js'), 'utf8');
  const sandbox = {
    TeleVaultUI: {
      Formatters: { bytes: (n) => `${n} B`, speed: (n) => `${n} B/s`, eta: () => '1s' },
      Icons: { play: () => '', pause: () => '', stop: () => '', upload: () => '', download: () => '', folder: () => '', file: () => '' },
    },
  };
  vm.runInNewContext(trackerSrc, sandbox);
  return sandbox.TeleVaultUI;
}

function httpGet(port, route) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: route, headers: { Authorization: 'Bearer tok' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      res.on('error', (err) => resolve({ status: res.statusCode, error: err }));
    });
    req.on('error', (err) => resolve({ error: err }));
  });
}

async function makeServer(t, readRange) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-p1dl-'));
  // Windows can briefly retain a child entry while the HTTP server drains
  // its final filesystem work. Retry transient ENOTEMPTY during recursive cleanup.
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  // >8MiB so projectVisibleActivity exposes the download (smaller
  // 'baixando' items are thumbnail noise and filtered out there).
  const payload = crypto.randomBytes(9 * 1024 * 1024);
  idx.putFile('/dl.bin', { size: payload.length, parts: [{ msgId: 9, size: payload.length }], fileId: 'fdl', wrappedKey: null, mtime: Date.now() });
  const storage = {
    readRange,
    async uploadFile() { return { msgId: 1, size: 0 }; },
    async deleteMessages() {},
  };
  const completed = [];
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x77), getVaultEpoch: () => 1, getPartSizeMib: () => 1,
    onTransferComplete: (item) => completed.push(item),
  });
  // Mirror the real app: engine.state() is emitted synchronously on every
  // onActivity. Capture each projection at that exact moment — including
  // the one right after tracker.error is set, before _untrack removes it.
  const activityTicks = [];
  const origOnActivity = srv.onActivity;
  srv.onActivity = () => {
    activityTicks.push(projectVisibleActivity(srv, null).filter((a) => a.type === 'baixando'));
    origOnActivity();
  };
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  return { srv, port, payload, completed, activityTicks };
}

// Feed the renderer tracker the exact sequence of activity projections
// the app emits (one per onActivity), then the empty tick after _untrack
// — exactly what TransfersView does on each state emission.
function classify(ticks, completed) {
  const { TransferHistoryTracker } = loadRendererTracker();
  const tracker = new TransferHistoryTracker();
  for (const snap of ticks) tracker.track(snap);
  tracker.track([]);
  const fed = ticks.length ? ticks[ticks.length - 1] : [];
  return { history: tracker.mergedHistory(completed), errors: tracker.errorHistory(), fed };
}

test('download concluido (GET real) NAO entra em Erros', async (t) => {
  const { srv, port, payload, completed, activityTicks } = await makeServer(t, async function* (_part, s, e) {
    const step = Math.ceil(payload.length / 12);
    for (let off = s; off <= e; off += step) {
      await new Promise((r) => setTimeout(r, 25));
      yield payload.subarray(off, Math.min(e + 1, off + step));
    }
  });
  const seenActive = [];
  const sampler = setInterval(() => { seenActive.push(...projectVisibleActivity(srv, null).filter((a) => a.type === 'baixando')); }, 10);
  t.after(() => clearInterval(sampler));
  const res = await httpGet(port, '/dl.bin');
  clearInterval(sampler);
  assert.equal(res.status, 200);
  assert.equal(Buffer.compare(res.body, payload), 0);
  const { history, errors, fed } = classify(activityTicks, completed);
  assert.ok(seenActive.length > 0, 'renderer nunca viu o download em atividade');
  assert.equal(errors.length, 0, `download concluido classificado como erro: ${JSON.stringify(errors)}`);
  assert.equal(history.length, 1, `esperava 1 concluida, historico=${JSON.stringify(history)}`);
  assert.equal(history[0].doneFlag, true);
});

test('download com falha real do storage entra em Erros, nao em Concluidas', async (t) => {
  const { srv, port, completed, activityTicks } = await makeServer(t, async function* (_part, s, e) {
    // >8MiB delivered before failing, so the projection exposes the item
    // to the renderer before the failure (same visibility rule as above).
    // Honours the slice: fails at 9MiB into a 9MiB+1MiB range... payload is
    // 9MiB total, so fail after 8.5MiB — still above the 8MiB visibility gate.
    const chunk = Buffer.alloc(512 * 1024, 0x61);
    let sent = 0;
    while (sent < 8.5 * 1024 * 1024) {
      await new Promise((r) => setTimeout(r, 10));
      yield chunk;
      sent += chunk.length;
    }
    throw Object.assign(new Error('read ECONNRESET do storage'), { code: 'ECONNRESET' });
  });
  const res = await httpGet(port, '/dl.bin');
  // Headers (200) precede the throw; the client sees a truncated body
  // and/or a socket error — either proves the GET failed mid-stream.
  assert.ok(res.error || !res.body || res.body.length < 9 * 1024 * 1024, `GET falho esperava erro/truncamento, status=${res.status} len=${res.body && res.body.length}`);
  assert.equal(completed.length, 0, 'download falho nao pode emitir onTransferComplete');
  const { history, errors, fed } = classify(activityTicks, completed);
  assert.ok(activityTicks.some((s) => s.length > 0), 'renderer nunca viu o download em atividade');
  assert.ok(activityTicks.some((s) => s.some((a) => a.error)), `nenhum tick carregou tracker.error: ${JSON.stringify(activityTicks)}`);
  assert.equal(history.length, 0, `falha real nao pode virar Concluida: ${JSON.stringify(history)}`);
  assert.equal(errors.length, 1, `falha real deve entrar em Erros: errors=${JSON.stringify(errors)} history=${JSON.stringify(history)}`);
  assert.equal(errors[0].name, 'dl.bin');
  assert.match(String(errors[0].error || ''), /ECONNRESET|storage/);
});
