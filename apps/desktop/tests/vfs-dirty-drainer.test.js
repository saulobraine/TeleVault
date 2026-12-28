'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  scanDirtyVfsEntries,
  spawnVfsScanWorker,
  markVfsEntryClean,
  markVfsEntryCleanAsync,
  VfsDirtyDrainer,
} = require('../src/engine/vfs-dirty-drainer');
const { uploadFileToDriveServer } = require('../src/main/ipc/upload-actions');
const { TelemetryCollector } = require('../src/engine/telemetry-collector');

// Termination hardening (familia ENOTEMPTY, molde electron-user-data):
// rm recursivo sob carga pode correr contra escrita assentando pos-teste;
// retry nomeado 3x so ENOTEMPTY|EBUSY|EPERM, backoff 50/100ms, erro final propaga.
function rmrfRetry(p) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return; }
    catch (err) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      const until = Date.now() + 50 * (attempt + 1);
      while (Date.now() < until) { /* settle spin: hook stays synchronous */ }
    }
  }
}

function createVfsFixture(rootDir, relSegments, content, metaObj) {
  const metaPath = path.join(rootDir, 'vfsMeta', ...relSegments);
  const dataPath = path.join(rootDir, 'vfs', ...relSegments);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  fs.mkdirSync(path.dirname(dataPath), { recursive: true });
  fs.writeFileSync(metaPath, JSON.stringify(metaObj));
  if (content !== null) fs.writeFileSync(dataPath, content);
  return { metaPath, dataPath };
}

test('scanDirtyVfsEntries encontra arquivos Dirty:true com colchetes [...] e ignora limpos ou sem dataPath', (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-scan-'));
  t.after(() => rmrfRetry(cacheDir));

  const valid = createVfsFixture(
    cacheDir,
    ['：webdav{60LBI}', 'Cursos [2026]', 'aula [01].mp4'],
    'video-bytes',
    { Dirty: true, Size: 11 },
  );
  createVfsFixture(
    cacheDir,
    ['：webdav{60LBI}', 'limpo.txt'],
    'ok',
    { Dirty: false, Size: 2 },
  );
  createVfsFixture(
    cacheDir,
    ['：webdav{60LBI}', 'sem-dados.bin'],
    null,
    { Dirty: true, Size: 10 },
  );

  const found = scanDirtyVfsEntries(cacheDir);
  assert.equal(found.length, 1);
  assert.equal(found[0].metaPath, valid.metaPath);
  assert.equal(found[0].dataPath, valid.dataPath);
  assert.equal(found[0].remotePath, '/Cursos [2026]/aula [01].mp4');
});

test('VfsDirtyDrainer envia via MKCOL+PUT para DriveServer loopback, marca Dirty:false e mantem Dirty:true em erro', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-drain-'));
  t.after(() => rmrfRetry(cacheDir));

  const okItem = createVfsFixture(
    cacheDir,
    ['：webdav{60LBI}', 'Pasta [A]', 'ok.txt'],
    'conteudo-ok',
    { Dirty: true },
  );
  const failItem = createVfsFixture(
    cacheDir,
    ['：webdav{60LBI}', 'Pasta [A]', 'falha.txt'],
    'conteudo-fail',
    { Dirty: true },
  );

  const puts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'PUT') {
        const decoded = decodeURIComponent(req.url);
        puts.push({ path: decoded, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
        if (decoded.endsWith('/falha.txt')) {
          res.writeHead(500);
          res.end('boom');
          return;
        }
      }
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const ensured = new Set();
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    uploadFile: (entry) => uploadFileToDriveServer({ port, token: 'tok-vfs' }, entry.dataPath, entry.remotePath, ensured),
    maxConcurrent: 2,
    log: () => {},
  });
  t.after(() => drainer.stop());

  // Idempotent double trigger while draining
  const p1 = drainer.trigger();
  const p2 = drainer.trigger();
  await Promise.all([p1, p2]);

  assert.equal(JSON.parse(fs.readFileSync(okItem.metaPath, 'utf8')).Dirty, false);
  assert.equal(JSON.parse(fs.readFileSync(failItem.metaPath, 'utf8')).Dirty, true);
  assert.ok(puts.some((p) => p.path === '/Pasta [A]/ok.txt' && p.auth === 'Bearer tok-vfs' && p.body === 'conteudo-ok'));
});

test('VfsDirtyDrainer reprograma batch falhado apos PUT transitorio sem novo login ou reinicio', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-retry-'));
  t.after(() => rmrfRetry(cacheDir));
  const items = ['one.bin', 'two.bin'].map((name) =>
    createVfsFixture(cacheDir, ['：webdav{60LBI}', name], `payload-${name}`, { Dirty: true }));
  let attempts = 0;
  let failBatch = true;
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    retryBaseMs: 10,
    retryMaxMs: 10,
    uploadFile: async () => {
      attempts++;
      if (failBatch) throw new Error('socket hang up');
    },
    log: () => {},
  });
  t.after(() => drainer.stop());

  await drainer.trigger();
  assert.equal(attempts, 2, 'primeiro batch deve tentar os dois arquivos');
  for (const item of items) assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, true);
  assert.equal(drainer.getRemainingCount(), 2, 'falhas nao devem ser reportadas como fila vazia');

  failBatch = false;
  // Poll the observable state, not the attempts counter: attempts is incremented at
  // the START of uploadFile, before markVfsEntryCleanAsync has rewritten Dirty:false,
  // so polling attempts can observe the retry before the metadata write lands.
  const allClean = () => items.every((item) => JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty === false);
  const deadline = Date.now() + 2000;
  while (!allClean() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(attempts, 4, 'retry deve ocorrer sem depender de um novo trigger externo');
  for (const item of items) assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, false);
  // getRemainingCount settles in the same microtask chain as the Dirty
  // writes; poll it on the event instead of reading a racing instant.
  const remainingDeadline = Date.now() + 2000;
  while (drainer.getRemainingCount() !== 0 && Date.now() < remainingDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(drainer.getRemainingCount(), 0);
});

test('TelemetryCollector reflete queda de pendingSyncCount ao marcar Dirty:false mesmo em modo nativo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-tel-'));
  t.after(() => rmrfRetry(dir));
  const cacheDir = path.join(dir, 'cache');

  const item = createVfsFixture(
    cacheDir,
    ['：webdav{60LBI}', 'item.bin'],
    'data',
    { Dirty: true },
  );

  const collector = new TelemetryCollector();
  const opts = {
    dataDir: dir,
    cacheDir,
    index: { allNodes: () => [] },
    status: 'montado',
    tg: null,
    webdavServer: { active: new Map(), _uploadQueue: [] },
    isStopping: () => false,
    onChange: () => {},
    isNativeMode: true,
    nativePendingOps: 0,
  };

  const pollPendingSyncCount = async (expected) => {
    const deadline = Date.now() + 5000;
    let snapshot = collector.collect(opts);
    while (snapshot.pendingSyncCount !== expected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
      snapshot = collector.collect(opts);
    }
    return snapshot;
  };

  collector.collect(opts);
  const before = await pollPendingSyncCount(1);
  assert.equal(before.pendingSyncCount, 1);

  markVfsEntryClean(item.metaPath);
  collector._pendingVfsScanAt = 0; // bypass 3s throttle for test
  collector.collect(opts);
  const after = await pollPendingSyncCount(0);
  assert.equal(after.pendingSyncCount, 0);
});

test('VfsDirtyDrainer escaneia via worker_threads sem bloquear timer de 10ms na thread principal e limpa via markVfsEntryCleanAsync', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-worker-'));
  t.after(() => rmrfRetry(cacheDir));

  const entries = [];
  for (let i = 0; i < 60; i++) {
    entries.push(createVfsFixture(
      cacheDir,
      ['：webdav{60LBI}', `Sub [${i % 5}]`, `file-${i}.bin`],
      `payload-${i}`,
      { Dirty: true },
    ));
  }

  let timerTicks = 0;
  const interval = setInterval(() => { timerTicks++; }, 10);
  t.after(() => clearInterval(interval));

  const uploaded = [];
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    scanEntries: (dir) => spawnVfsScanWorker(dir),
    uploadFile: async (entry) => {
      uploaded.push(entry.remotePath);
      await new Promise((r) => setTimeout(r, 2));
    },
    maxConcurrent: 4,
    log: () => {},
  });
  t.after(() => drainer.stop());

  await drainer.trigger();
  assert.equal(uploaded.length, 60);
  assert.ok(timerTicks >= 1, `expected main-thread 10ms timer to tick while worker scanned/drained, got ${timerTicks}`);

  for (const item of entries) {
    assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, false);
  }

  const direct = createVfsFixture(cacheDir, ['：webdav{60LBI}', 'direct.bin'], 'x', { Dirty: true });
  await markVfsEntryCleanAsync(direct.metaPath);
  assert.equal(JSON.parse(fs.readFileSync(direct.metaPath, 'utf8')).Dirty, false);
});

test('VfsDirtyDrainer respeita getMaxConcurrent > 4 (ex.: 8) e escala dinamicamente via notifyConcurrencyChange', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-dyn-'));
  t.after(() => rmrfRetry(cacheDir));

  const items = [];
  for (let i = 0; i < 10; i++) {
    items.push(createVfsFixture(cacheDir, ['：webdav{60LBI}', `file-${i}.bin`], `data-${i}`, { Dirty: true }));
  }

  let limit = 1;
  let inFlight = 0;
  let peakInFlight = 0;
  let draining = false;
  const gates = [];
  let waitFirstStarted = null;
  let waitScaledToEight = null;
  const firstStarted = new Promise((resolve) => { waitFirstStarted = resolve; });
  const scaledToEight = new Promise((resolve) => { waitScaledToEight = resolve; });

  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    scanEntries: async () => items.map((x, idx) => ({ metaPath: x.metaPath, dataPath: x.dataPath, remotePath: `/file-${idx}.bin` })),
    getMaxConcurrent: () => limit,
    uploadFile: () => new Promise((resolve) => {
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      if (inFlight >= 1 && waitFirstStarted) { waitFirstStarted(); waitFirstStarted = null; }
      if (inFlight >= 8 && waitScaledToEight) { waitScaledToEight(); waitScaledToEight = null; }
      const release = () => {
        inFlight--;
        resolve();
      };
      if (draining) {
        release();
        return;
      }
      gates.push(release);
    }),
    log: () => {},
  });
  // Every other drainer test stops its instance; without this the drainer's
  // timers keep the event loop alive and the runner reports a pending promise.
  t.after(() => drainer.stop());

  const drainPromise = drainer.trigger();
  const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout aguardando ${label} (${ms}ms)`)), ms);
      timer.unref?.();
    }),
  ]);
  const settleCeilingMs = 5000;
  await withTimeout(firstStarted, settleCeilingMs, 'primeiro upload');
  assert.equal(inFlight, 1, 'primeiro upload deve iniciar dentro do teto de espera');

  limit = 8;
  drainer.notifyConcurrencyChange();
  await withTimeout(scaledToEight, settleCeilingMs, 'escala para 8');
  assert.equal(inFlight, 8, 'notifyConcurrencyChange deve escalar dentro do teto de espera');
  assert.equal(peakInFlight, 8);

  draining = true;
  while (gates.length > 0) gates.shift()();
  await withTimeout(drainPromise, settleCeilingMs, 'drainPromise');
  assert.equal(inFlight, 0, 'uploads gated devem terminar dentro do teto de espera');
  for (const item of items) {
    assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, false);
  }
});

test('falha na reposicao (refill) agenda retry e nao abandona itens restantes', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vfs-refill-'));
  t.after(() => rmrfRetry(cacheDir));
  const items = [];
  for (let i = 0; i < 4; i++) items.push(createVfsFixture(cacheDir, ['：webdav{60LBI}', `f${i}.bin`], 'x', { Dirty: true }));
  const dirtyState = new Map(items.map((item) => [item.metaPath, true]));
  let scanCalls = 0;
  const drainer = new VfsDirtyDrainer({
    getCacheDir: () => cacheDir,
    batchSize: 2,
    retryBaseMs: 10,
    retryMaxMs: 10,
    scanEntries: async () => {
      scanCalls++;
      if (scanCalls === 2) throw new Error('worker-spawn-failed');
      return items
        .filter((item) => dirtyState.get(item.metaPath))
        .slice(0, 2)
        .map((item, idx) => ({ metaPath: item.metaPath, dataPath: item.dataPath, remotePath: `/f${idx}.bin` }));
    },
    uploadFile: async (entry) => {
      dirtyState.set(entry.metaPath, false);
    },
    log: () => {},
  });
  let stopped = false;
  t.after(() => { if (!stopped) { stopped = true; drainer.stop(); } });
  await drainer.trigger();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (items.every((item) => !dirtyState.get(item.metaPath))) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  stopped = true;
  drainer.stop();
  const cleanDeadline = Date.now() + 5000;
  while (Date.now() < cleanDeadline) {
    if (items.every((item) => JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty === false)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(scanCalls >= 3, true, 'retry deve reescanear apos a falha de refill');
  for (const item of items) assert.equal(JSON.parse(fs.readFileSync(item.metaPath, 'utf8')).Dirty, false);
});
