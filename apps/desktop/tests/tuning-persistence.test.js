'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

const { Engine } = require('../src/engine');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');

test('DriveServer aceita maxUploads e setMaxUploads ate 100', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-max-uploads-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const srv = new DriveServer({
    index: new IndexStore(path.join(dir, 'index.json')),
    storage: null,
    tmpDir: dir,
    maxUploads: 75,
  });
  assert.equal(srv.maxUploads, 75);
  assert.equal(srv.setMaxUploads(100), 100);
  assert.equal(srv.maxUploads, 100);
  assert.equal(srv.setMaxUploads(500), 100);
  assert.equal(srv.maxUploads, 100);
  assert.equal(srv.setMaxUploads(0), 1);
  assert.equal(srv.maxUploads, 1);
});

test('Engine.saveOptions persiste tuning (sem resetar partSizeKib para 512), propaga para tg.tuning e DriveServer.setMaxUploads', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-tuning-persist-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const savedConfigs = [];
  const config = { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' };
  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config,
    saveConfig: (cfg) => savedConfigs.push(JSON.parse(JSON.stringify(cfg))),
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine._startServer();
  engine._newClient('');

  const applied = await engine.saveOptions({
    partSizeMib: 2048,
    transfersSimultaneas: 64,
    tuning: {
      partSizeKib: 2048,
      uploadLanes: 6,
      readParallelism: 8,
    },
  });

  assert.equal(applied.partSizeMib, 2048);
  assert.equal(applied.transfersSimultaneas, 64);
  assert.equal(applied.tuning.partSizeKib, 2048);
  assert.equal(applied.tuning.logicalPartMib, 2048);
  assert.equal(applied.tuning.transfers, 64);
  assert.equal(applied.tuning.uploadLanes, 6);
  assert.equal(applied.tuning.readParallelism, 8);

  // Reopening Options (read) must preserve partSizeKib=2048, not reset to 512.
  const reopened = engine.opcoes();
  assert.equal(reopened.tuning.partSizeKib, 2048);
  assert.equal(reopened.partSizeMib, 2048);
  assert.equal(reopened.transfersSimultaneas, 64);

  // Live propagation to tg.tuning and DriveServer.maxUploads.
  assert.equal(engine.tg.tuning.partSizeKib, 2048);
  assert.equal(engine.tg.tuning.uploadLanes, 6);
  assert.equal(engine.tg.tuning.logicalPartMib, 2048);
  assert.equal(engine.server.maxUploads, 64);

  // IPC structured-clone safety (no functions inside state().tuning or opcoes().tuning).
  assert.doesNotThrow(() => structuredClone(reopened));
  assert.doesNotThrow(() => structuredClone(engine.state()));
  assert.equal(engine.state().partSizeMib, 2048);
  assert.equal(engine.state().tuning.partSizeKib, 2048);

  // Persisted config must hydrate a fresh Engine instance on restart.
  const lastSaved = savedConfigs[savedConfigs.length - 1];
  const engine2 = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: lastSaved,
  });
  t.after(async () => { await engine2.shutdown().catch(() => {}); });

  engine2._newClient('');
  assert.equal(engine2.opcoes().tuning.partSizeKib, 2048);
  assert.equal(engine2.opcoes().partSizeMib, 2048);
  assert.equal(engine2.opcoes().transfersSimultaneas, 64);
  assert.equal(engine2.tg.tuning.partSizeKib, 2048);
  assert.equal(engine2.tg.tuning.uploadLanes, 6);
});

test('Engine.saveOptions re-deriva prewarm quando transfers muda e o trio vem ecoado do DOM, mas honra edição real e desligado', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-prewarm-hybrid-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' },
    saveConfig: () => {},
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });
  await engine._startServer();
  engine._newClient('');

  const base = await engine.saveOptions({ transfersSimultaneas: 4 });
  assert.equal(base.tuning.prewarmWorkers, 8);
  assert.equal(base.tuning.prewarmMaxFiles, 200);
  assert.equal(base.tuning.prewarmMaxQueue, 400);

  const raised = await engine.saveOptions({ transfersSimultaneas: 10, tuning: { ...engine.opcoes().tuning } });
  assert.equal(raised.tuning.transfers, 10);
  assert.equal(raised.tuning.prewarmWorkers, 20, 'eco do DOM + transfers mudou = re-deriva workers');
  assert.equal(raised.tuning.prewarmMaxFiles, 500, 'eco do DOM + transfers mudou = re-deriva arquivos');
  assert.equal(raised.tuning.prewarmMaxQueue, 1000, 'eco do DOM + transfers mudou = re-deriva fila');
  assert.equal(engine.tg.tuning.prewarmWorkers, 20, 'tg.tuning ao vivo recebe o derivado');

  const edited = await engine.saveOptions({ transfersSimultaneas: 12, tuning: { prewarmWorkers: 6, prewarmMaxFiles: 150, prewarmMaxQueue: 300 } });
  assert.equal(edited.tuning.prewarmWorkers, 6, 'edição real de workers é honrada');
  assert.equal(edited.tuning.prewarmMaxFiles, 150, 'edição real de arquivos é honrada');
  assert.equal(edited.tuning.prewarmMaxQueue, 300, 'edição real de fila é honrada');

  const off = await engine.saveOptions({ tuning: { prewarmWorkers: 0 } });
  assert.equal(off.tuning.prewarmWorkers, 0);
  const stillOff = await engine.saveOptions({ transfersSimultaneas: 2, tuning: { ...engine.opcoes().tuning } });
  assert.equal(stillOff.tuning.prewarmWorkers, 0, 'desligado permanece desligado após mudar transfers');
});

test('saveOptions durante prewarm em andamento não ressuscita trio ecoado e o drain passa a usar os workers ao vivo', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-prewarm-inflight-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  let releaseGate = null;
  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' },
    saveConfig: () => {},
  });
  t.after(async () => { if (releaseGate) releaseGate(); await engine.shutdown().catch(() => {}); });
  await engine._startServer();
  engine._newClient('');

  const base = await engine.saveOptions({ transfersSimultaneas: 4 });
  assert.equal(base.tuning.prewarmWorkers, 8);

  const tg = engine.tg; // previews já é o PreviewCache do _newClient; não substituir
  tg._warmMessageCache = async () => {};
  tg._recordPeRegion = () => [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  tg._trecho = async () => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await gate;
    concurrent -= 1;
    return Buffer.alloc(16);
  };

  const files = Array.from({ length: 300 }, (_, i) => ({
    path: `/fotos/foto_${i}.jpg`,
    parts: [{ msgId: 5000 + i, size: 1024 * 1024, encSize: 1024 * 1024, chat: null }],
  }));
  tg.prewarm(files);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tg._prewarm.activeCount, 8, 'drain em andamento com os 8 workers de transfers=4');

  const saved = await engine.saveOptions({ transfersSimultaneas: 10, tuning: { ...engine.opcoes().tuning } });
  assert.equal(saved.tuning.prewarmWorkers, 20, 'eco + transfers mudou deriva mesmo durante o prewarm');
  assert.equal(tg.tuning.prewarmWorkers, 20, 'tg.tuning ao vivo já é o derivado');
  assert.equal(tg.tuning.prewarmMaxFiles, 500);

  releaseGate();
  for (let i = 0; i < 1000 && (tg._prewarm.queue.length > 0 || tg._prewarm.activeCount > 0); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(tg._prewarm.queue.length, 0);
  assert.equal(tg._prewarm.activeCount, 0);
  assert.ok(maxConcurrent > 8, `drain deve ultrapassar os 8 workers antigos após o save (max=${maxConcurrent})`);
  assert.equal(tg.tuning.prewarmWorkers, 20, 'trio antigo ecoado não ressuscita depois do drain');
  assert.equal(tg._prewarm.queuedKeys.size, 0);
});

test('save+load de opções com 13 mil arquivos sintéticos em memória mantém trio derivado e serializa limpo', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-options-13k-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const savedConfigs = [];
  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' },
    saveConfig: (cfg) => savedConfigs.push(JSON.parse(JSON.stringify(cfg))),
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });
  await engine._startServer();
  engine._newClient('');

  await engine.saveOptions({ transfersSimultaneas: 4 });
  engine.tg._syntheticBackingFiles = Array.from({ length: 13000 }, (_, i) => ({
    path: `/pasta-${Math.floor(i / 500)}/arquivo_${i}.jpg`,
    parts: [{ msgId: 200000 + i, size: 1024 * 1024, encSize: 1024 * 1024, chat: null }],
  }));

  const saved = await engine.saveOptions({ transfersSimultaneas: 10, tuning: { ...engine.opcoes().tuning } });
  assert.equal(saved.tuning.prewarmWorkers, 20);
  assert.equal(saved.tuning.prewarmMaxFiles, 500);
  assert.equal(saved.tuning.prewarmMaxQueue, 1000);

  const reopened = engine.opcoes();
  assert.equal(reopened.tuning.prewarmWorkers, 20);
  assert.doesNotThrow(() => structuredClone(reopened));
  assert.doesNotThrow(() => structuredClone(engine.state()));
  assert.doesNotThrow(() => JSON.stringify(savedConfigs[savedConfigs.length - 1]));
});

test('manager ignora valores inválidos de tuning e volta aos derivados seguros', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-options-invalid-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: { apiId: '12345', apiHash: '0123456789abcdef0123456789abcdef' },
    saveConfig: () => {},
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });
  await engine._startServer();
  engine._newClient('');

  const saved = await engine.saveOptions({
    transfersSimultaneas: 10,
    tuning: { prewarmWorkers: 'abc', increaseFactor: 'x', decayEvery: 'y' },
  });
  assert.equal(saved.tuning.prewarmWorkers, 20, 'workers inválido volta ao derivado de transfers=10');
  assert.equal(saved.tuning.increaseFactor, 1.5, 'fator inválido volta ao default do main');
  assert.equal(saved.tuning.decayEvery, 10);
});
