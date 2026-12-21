'use strict';
// Ciclo 10:51 — janela queued=false pos-grant pre-primeiro-byte (diagnostico).
// uploadEncryptedParts (put-upload.ts): tracker.queued=true antes do acquire,
// queued=false IMEDIATO apos o grant do pool, mas runUploadWithSlot ainda roda
// channelFor + prepareResumeOrCleanStale (checkpoint load/reencrypt) antes do
// primeiro sendParts. Pergunta: algum consumidor le queued e se comporta
// errado nessa janela? Repro com ctx fake minimo sobre o modulo REAL
// (somente leitura de comportamento; nenhuma edicao de produto).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { UploadPool } = require('../src/webdav/upload-pool');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');

const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

function makeCheckpointDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-queued-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makeCtx({ pool, trackers, delayCheckpointMs = 60 }) {
  let nextId = 0;
  const uploads = [];
  return {
    uploads: pool,
    checkpointDir: 'C:\\Temp\\fake-checkpoints',
    allowPartRetryPark: false,
    getMasterKey: () => Buffer.alloc(32, 7),
    getVaultEpoch: () => 1,
    hooks: { channelFor: async () => null },
    log: () => {},
    onActivity: () => {},
    registerTransferControl: () => {},
    _track: (type, name, total, path) => {
      const t = {
        id: `t${++nextId}`, type, name, path, total, done: 0,
        started: 1, queued: undefined, paused: false, manualPaused: false,
        speedBps: 0, set(n) { this.done = n; },
      };
      trackers.push(t);
      return t;
    },
    _untrack: () => {},
    storage: {
      async uploadFile(filePath, partName) {
        uploads.push({ filePath, partName, at: Date.now() });
        return { msgId: 42 };
      },
    },
    _delayCheckpointMs: delayCheckpointMs,
    _uploads: uploads,
  };
}

// store + prepareResume sao internos de put-upload.ts e leem checkpointDir via
// createCheckpointStore(ctx) do modulo real — com checkpointDir inexistente o
// load retorna null rapido. Para FORCAR a janela longa, interceptamos via
// checkpointDir apontando para um dir TEMP vazio + hooks.channelFor lento:
// channelFor roda dentro da janela (await antes de sendParts).

function makeState() {
  return {
    totalPlain: 10, totalEnc: 10, partSizeMib: 20, contentSha256: 'a'.repeat(64),
    partsMeta: [{ partIndex: 0, plainSize: 10, encSize: 10, filePath: 'C:\\Temp\\part0.bin' }],
    uploadedParts: [], startEpoch: 1, fileKey: Buffer.alloc(32, 9), fileId: 'f1',
    // R2 (#154): o caminho real sempre tem wrappedKey (gerado na cifra em
    // put-receive). Sem ele, serializeCheckpoint lança TypeError cru — o
    // fixture ganha o envelope válido p/ exercitar a janela queued.
    wrappedKey: { v: 1, iv: 'iv', tag: 'tag', ct: 'ct' },
    ref: null, recvAt: { manualPaused: false },
  };
}

const isCancelledFn = () => Object.assign(() => false, { onCancel: null, cancel: () => {} });

test('janela: apos o grant, queued=false enquanto channelFor/prep ainda nao enviou byte', async (t) => {
  const trackers = [];
  const gate = deferred();
  const pool = new UploadPool(1, () => {});
  const ctx = makeCtx({ pool, trackers });
  ctx.hooks.channelFor = async () => { await gate.promise; return null; };
  ctx.checkpointDir = makeCheckpointDir(t);

  const running = uploadEncryptedParts(ctx, '/file.bin', makeState(), isCancelledFn());
  // Espera o grant acontecer (slot sai do pool) sem liberar channelFor.
  for (let i = 0; i < 50 && trackers.length === 0; i++) await tick();
  assert.equal(trackers.length, 1);
  await tick(); await tick();

  const inWindow = trackers[0].queued === false && ctx._uploads.length === 0;
  gate.resolve();
  await running;

  assert.equal(inWindow, true, 'janela pos-grant pre-byte nao reproduziu (queued ja false? uploads>0?)');
  assert.equal(ctx._uploads.length, 1, 'byte so sai depois do gate');
});

test('consumidores: summarizeTransfers conta a janela como activeUploads (telemetria)', async () => {
  const { projectVisibleActivity } = require('../src/engine/telemetry-collector');
  const fakeServer = {
    active: new Map([['t1', {
      id: 't1', type: 'enviando', name: 'file.bin', path: '/file.bin',
      done: 0, total: 10, started: 1, speedBps: 0, queued: false,
    }]]),
  };
  const visible = projectVisibleActivity(fakeServer, null);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].queued, false, 'UI projeta queued=false -> rotulo em andamento, 0 bytes');
});

test('pool: contagem de simultaneas nao usa tracker.queued (gate e o _slots interno)', async () => {
  const pool = new UploadPool(1, () => {});
  const a = await pool.acquire();
  let admitted = false;
  const b = pool.acquire().then((s) => { admitted = true; return s; });
  await tick(); await tick();
  assert.equal(admitted, false, 'pool admitiu alem do teto durante a janela');
  pool.release(a);
  const slotB = await b;
  assert.equal(admitted, true);
  pool.release(slotB);
});

test('cancel na janela: isCancelled() e checado apos channelFor antes do envio', async (t) => {
  const trackers = [];
  const gate = deferred();
  const pool = new UploadPool(1, () => {});
  const ctx = makeCtx({ pool, trackers });
  ctx.hooks.channelFor = async () => { await gate.promise; return null; };
  ctx.checkpointDir = makeCheckpointDir(t);

  let cancelled = false;
  const isCancelled = Object.assign(() => cancelled, { onCancel: null, cancel: () => { cancelled = true; } });
  const running = uploadEncryptedParts(ctx, '/file.bin', makeState(), isCancelled);
  for (let i = 0; i < 50 && trackers.length === 0; i++) await tick();
  await tick(); await tick();
  assert.equal(trackers[0].queued, false, 'pre-condicao: dentro da janela');
  cancelled = true;
  gate.resolve();
  await assert.rejects(running, /cancel|abort|ECONNABORTED/i);
  assert.equal(ctx._uploads.length, 0, 'nenhum byte enviado apos cancel na janela');
});
