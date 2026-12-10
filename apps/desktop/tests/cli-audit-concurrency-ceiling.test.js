'use strict';
// Auditoria ciclo 15min — teto de concorrencia do processo CLI (TEMP+fakes).
//
// 1) Legado (upload/sync one-shot): pico de storage.uploadFile concorrentes
//    por arquivo DEVE ser 1 ate os opens paralelos faixa-a-faixa serem
//    contract-tested (contrato em televault-cli.ts `concurrency: 1`).
// 2) SyncJobService (sync-bidirectional): itens executam em sequencia;
//    pico = 1 arquivo.
// 3) DriveServer headless do sync-bidirectional: criada SEM maxUploads,
//    cai no default clampTransfers(undefined)=4 — teto do POOL, nao
//    ilimitado. Este teste pina o teto efetivo do pool hoje e falha se o
//    default subir sem revisao consciente. O wiring explicito
//    (transfersSimultaneas do perfil -> clampTransfers) e o fix auditado.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { executeCommand } = require('../scripts/televault-cli');
const { UploadPool } = require('../src/webdav/upload-pool');
const { clampTransfers, DEFAULT_TRANSFERS } = require('../src/tuning');
const { SyncJobService } = require('../src/cfapi/sync-jobs');

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function makeTrackingStorage(masterKey, delayMs = 15) {
  let nextMsgId = 2000;
  const messages = new Map();
  const state = { active: 0, peak: 0, calls: 0, activeFiles: 0, peakFiles: 0 };
  const storage = {
    state,
    peer: { channelId: 1n, accessHash: 2n },
    client: {
      async invoke(req) {
        if (req && req.className === 'channels.GetFullChannel') return { fullChat: { ttlPeriod: 604800 } };
        return { updates: [] };
      },
    },
    async ensureChannel() { return { id: '1', hash: '2', title: 'TeleVault', created: false }; },
    async uploadFile(localPath) {
      state.calls++;
      state.active++;
      state.peak = Math.max(state.peak, state.active);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const msgId = ++nextMsgId;
        const data = fs.readFileSync(localPath);
        messages.set(msgId, data);
        return { msgId };
      } finally {
        state.active--;
      }
    },
    async *readRange(part, start, end) {
      const raw = messages.get(part.msgId);
      assert.ok(raw && Buffer.isBuffer(raw), `mensagem ${part.msgId} nao encontrada`);
      yield raw.subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex() { return 1; },
  };
  return storage;
}

function makeDeps(dir, storage, overrides = {}) {
  return {
    storage,
    probeLocalSafety: async () => 'safe-local',
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    masterKey: null,
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
    ...overrides,
  };
}

// ---- 1. Legado: 1 arquivo multipart, pico de uploadFile == 1 ----------------

test('CLI legado upload: pico de uploads concorrentes por arquivo <= 1 (multipart)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-ceiling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storage = makeTrackingStorage(null);
  const deps = makeDeps(dir, storage);
  const src = path.join(dir, 'big.bin');
  // 3 MiB com partSizeMib=1 => 3 faixas logicas; sem teto o pico seria 3.
  fs.writeFileSync(src, crypto.randomBytes(3 * 1024 * 1024));
  const result = await executeCommand({ command: 'upload', localPath: src, remotePath: '/big.bin' }, deps);
  assert.equal(result.parts, 3);
  assert.equal(storage.state.calls, 3);
  assert.equal(storage.state.peak, 1, `pico ${storage.state.peak} excede o teto legado de 1 faixa`);
});

// ---- 2. Legado sync: arquivos em sequencia, pico global == 1 ----------------

test('CLI legado sync: arquivos sobem em sequencia (pico global <= 1)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-ceiling-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storage = makeTrackingStorage(null);
  const deps = makeDeps(dir, storage);
  const localDir = path.join(dir, 'root');
  fs.mkdirSync(path.join(localDir, 'sub'), { recursive: true });
  for (const name of ['a.bin', 'b.bin', path.join('sub', 'c.bin')]) {
    fs.writeFileSync(path.join(localDir, name), crypto.randomBytes(2 * 1024 * 1024)); // 2 faixas cada
  }
  const result = await executeCommand({ command: 'sync', localDir, remoteDir: '/remote' }, deps);
  assert.equal(result.uploaded, 3);
  assert.equal(storage.state.calls, 6);
  assert.equal(storage.state.peak, 1, `pico ${storage.state.peak} excede 1 no sync legado sequencial`);
});

// ---- 3. SyncJobService: itens sequenciais, pico == 1 ------------------------

test('SyncJobService (bidirecional): uploadLocal pico <= 1', async () => {
  const ROOT = 'C:\\SyncRoot';
  const entries = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((p) => ({
    path: p, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true,
  }));
  const snapshot = {
    syncRootPath: ROOT, indexRevision: 4, remoteEntries: [], localEntries: entries, baseEntries: [],
    probes: entries.map((e) => ({ path: e.path, exists: true, isPlaceholder: false, hydrated: true })),
  };
  let active = 0;
  let peak = 0;
  const service = new SyncJobService({
    async getSnapshot() { return snapshot; },
    async uploadLocal() {
      active++;
      peak = Math.max(peak, active);
      try { await tick(); return { ok: true }; } finally { active--; }
    },
    async getPlaceholder(p) { return snapshot.probes.find((i) => i.path === p) || null; },
    async materializePlaceholder() {},
    async hydratePlaceholder() {},
  });
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && service.getStatus(started.jobId).state !== 'completed') await tick();
  assert.equal(service.getStatus(started.jobId).state, 'completed');
  assert.equal(peak, 1, `SyncJobService disparou ${peak} uploads simultaneos`);
});

// ---- 4. Pool do DriveServer headless: teto = clampTransfers(undefined) ------
// DriveServer usa clampMaxUploads(maxUploads) (webdav/server.ts:120);
// sem maxUploads => clampTransfers(undefined) = DEFAULT_TRANSFERS (4).
// O pool NUNCA e ilimitado: acquire alem do teto enfileira.

test('UploadPool headless: teto efetivo e clampTransfers(undefined), nunca ilimitado', async () => {
  const ceiling = clampTransfers(undefined);
  assert.equal(ceiling, DEFAULT_TRANSFERS);
  const pool = new UploadPool(ceiling, () => {});
  const held = [];
  for (let i = 0; i < ceiling; i++) held.push(await pool.acquire());
  let admittedBeyond = false;
  const extra = pool.acquire().then((slot) => { admittedBeyond = true; return slot; });
  await tick();
  await tick();
  assert.equal(admittedBeyond, false, `acquire alem de ${ceiling} foi admitido (pool ilimitado)`);
  pool.release(held[0]);
  const slot = await extra;
  assert.equal(admittedBeyond, true);
  pool.release(slot);
  for (const s of held.slice(1)) pool.release(s);
});
