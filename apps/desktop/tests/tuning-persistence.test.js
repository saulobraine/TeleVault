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
