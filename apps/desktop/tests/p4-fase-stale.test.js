'use strict';
// P4 FaseStale (print dev.32): parts 01-05 done / 06 uploading constando
// CRIPTOGRAFANDO (roxo, 10%). Reproducao ponta-a-ponta via PUT real
// (DriveServer + CfApiRemoteBridge) amostrando projectVisibleActivity —
// NUNCA objetos sinteticos (fraqueza apontada pelo Watchtower no P3).
//
// Caminhos cobertos:
//  (a) upload novo fase1 -> fase 2 lenta;
//  (b) retomada com checkpoint (falha na p2, retry reutiliza p0/p1);
//  (c) contencao de slot (2o PUT estacionado no FIFO);
//  (d) retry de parte estacionada (sendOnePartWithRetryPark).
// Em todos: durante a fase 2 a projecao NAO pode carregar phase de
// preparacao ('recebendo'/'aguardando-cripto') ao lado de partsState ativo;
// a fase 1 continua phase='recebendo' ate a conversao.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');
const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeRig(t, { storage, maxUploads, serverOpts = {} }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-p4-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok', maxUploads,
    getMasterKey: () => Buffer.alloc(32, 0x66), getVaultEpoch: () => 1, getPartSizeMib: () => 1,
    ...serverOpts,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const mkBridge = () => new CfApiRemoteBridge({
    syncRootPath: root, baseUrl: `http://127.0.0.1:${port}`, token: 'tok',
    send: async () => ({ ok: true }), log: () => {}, idleTimeoutMs: 60000, backstopMs: 120000,
  });
  const ticks = [];
  const capture = () => {
    for (const item of projectVisibleActivity(srv, null)) {
      ticks.push({
        name: item.name, phase: item.phase || null, queued: !!item.queued, paused: !!item.paused,
        parts: (item.partsState || []).map((p) => p.status[0]).join(''),
      });
    }
  };
  // Amostragem por EVENTO (hardening Vega/QA5): o sampler de 25ms perdia a
  // janela curta da fase 1 sob concurrency=2 (~1/3 das runs). onActivity
  // dispara em TODA transicao de fase (put.ts marca phase e emite), entao a
  // primeira projecao com phase=recebendo e capturada no tick do evento —
  // sem depender de intervalo. O intervalo de 25ms fica como rede de
  // seguranca p/ transicoes sem onActivity (tracker.set por chunk).
  const origOnActivity = srv.onActivity;
  srv.onActivity = () => { capture(); origOnActivity(); };
  const sampler = setInterval(capture, 25);
  t.after(() => clearInterval(sampler));
  return { dir, srv, root, ticks, mkBridge, stop: () => clearInterval(sampler) };
}

function assertNoStalePhase(ticks, label) {
  const stale = ticks.filter((tk) => (tk.phase === 'recebendo' || tk.phase === 'aguardando-cripto') && tk.parts && /d|u/.test(tk.parts));
  assert.equal(stale.length, 0, `${label}: phase de preparacao coexistindo com envio real: ${JSON.stringify(stale.slice(0, 3))} ticks=${JSON.stringify(ticks.slice(0, 6))}`);
  // Fase 1 legitima: pelo menos um tick inicial com phase=recebendo sem parts.
  assert.ok(ticks.some((tk) => tk.phase === 'recebendo' && !tk.parts), `${label}: fase 1 nao projetou phase=recebendo: ${JSON.stringify(ticks.slice(0, 6))}`);
}

test('(a) upload novo fase1->fase2 lenta: projecao sem phase stale', async (t) => {
  let nextMsgId = 100;
  const storage = {
    async uploadFile(localPath, _n, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      await sleep(250);
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      return { msgId: nextMsgId++, size: data.length };
    },
    async deleteMessages() {},
  };
  const { root, ticks, mkBridge, stop } = await makeRig(t, { storage });
  const file = path.join(root, 'novo.bin');
  fs.writeFileSync(file, crypto.randomBytes(6 * 1024 * 1024));
  const result = await mkBridge().uploadFile(file);
  stop();
  assert.ok(result.fileId);
  assertNoStalePhase(ticks, 'novo');
});

test('(b) retomada com checkpoint: projecao sem phase stale na fase 2', async (t) => {
  let nextMsgId = 300;
  let failPart = true;
  const storage = {
    async uploadFile(localPath, displayName, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      if (failPart && /\.p2\.bin$/.test(displayName || '')) throw new Error('falha-injetada-p2');
      await sleep(150);
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      return { msgId: nextMsgId++, size: data.length };
    },
    async deleteMessages() {},
  };
  const { root, ticks, mkBridge, stop } = await makeRig(t, { storage });
  const file = path.join(root, 'resume.bin');
  fs.writeFileSync(file, crypto.randomBytes(6 * 1024 * 1024));
  const bridge = mkBridge();
  await assert.rejects(() => bridge.uploadFile(file));
  failPart = false;
  const before = ticks.length;
  const result = await bridge.uploadFile(file);
  stop();
  assert.ok(result.fileId);
  assertNoStalePhase(ticks.slice(before), 'retomada');
});

test('(c) contencao de slot: PUT estacionado projeta fase 1 sem parts', async (t) => {
  let nextMsgId = 500;
  const storage = {
    async uploadFile(localPath, _n, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      await sleep(400);
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      return { msgId: nextMsgId++, size: data.length };
    },
    async deleteMessages() {},
  };
  const { root, ticks, mkBridge, stop } = await makeRig(t, { storage, maxUploads: 1 });
  for (const n of ['a.bin', 'b.bin']) fs.writeFileSync(path.join(root, n), crypto.randomBytes(3 * 1024 * 1024));
  const p1 = mkBridge().uploadFile(path.join(root, 'a.bin'));
  await sleep(150);
  const p2 = mkBridge().uploadFile(path.join(root, 'b.bin'));
  await Promise.all([p1, p2]);
  stop();
  assertNoStalePhase(ticks.filter((tk) => tk.name === 'b.bin'), 'contencao');
});

test('(d) retry de parte estacionada: projecao sem phase stale', async (t) => {
  let attempts = 0;
  const storage = {
    async uploadFile(localPath, _n, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      attempts++;
      if (attempts === 1) throw new Error('transient-injetado');
      await sleep(200);
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      return { msgId: 400 + attempts, size: data.length };
    },
    async deleteMessages() {},
  };
  const { srv, root, ticks, mkBridge, stop } = await makeRig(t, {
    storage, serverOpts: { allowPartRetryPark: true, partRetryParkMs: 60000 },
  });
  const file = path.join(root, 'park.bin');
  fs.writeFileSync(file, crypto.randomBytes(2 * 1024 * 1024));
  const promise = mkBridge().uploadFile(file);
  const deadline = Date.now() + 15000;
  let retried = false;
  while (Date.now() < deadline && !retried) {
    for (const [id, item] of srv.active.entries()) {
      const ctrl = srv._transferControls?.get(id);
      const errIdx = item.partsState?.findIndex((p) => p.status === 'error') ?? -1;
      if (ctrl && typeof ctrl.retryPart === 'function' && errIdx >= 0) retried = ctrl.retryPart(errIdx);
    }
    if (!retried) await sleep(50);
  }
  assert.ok(retried, 'retryPart nunca resolveu o park');
  const result = await promise;
  stop();
  assert.ok(result.fileId);
  assertNoStalePhase(ticks, 'retry');
});
