'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

const brand = require('../src/brand');
const { AutoUpdaterService } = require('../src/updater');
const { ApiCredentialsStore } = require('../src/api-key');
const { VaultManager } = require('../src/engine/vault-manager');
const { TelemetryCollector, formatDcLabel, classifyFileCategory } = require('../src/engine/telemetry-collector');

test('BrandConfig expõe metadados imutáveis e fábrica BrandConfig.create()', () => {
  assert.equal(Object.isFrozen(brand), true);
  assert.equal(brand.appName, 'TeleVault');
  assert.equal(brand.appId, 'com.televault.app');
  assert.equal(brand.envPrefix, 'TELEVAULT');
  assert.equal(brand.legacyEnvPrefix, 'TELEDISCO');
  assert.ok(brand.appVersion);

  const fresh = brand.BrandConfig.create();
  assert.equal(Object.isFrozen(fresh), true);
  assert.equal(fresh.appName, brand.appName);
});

test('AutoUpdaterService sanitiza erros HTML, identifica 404 e resolve repositório GitHub', () => {
  const statuses = [];
  const logs = [];
  const svc = new AutoUpdaterService();
  svc._onStatus = (s) => statuses.push(s);
  svc._log = (msg) => logs.push(msg);

  const sanitized = svc.sanitizeError(new Error('<html><style>body{}</style><body>Erro &amp; <b>404</b>&nbsp;Not Found</body></html>'));
  assert.equal(sanitized, 'Erro & 404 Not Found');

  const longErr = svc.sanitizeError(new Error('x'.repeat(250)));
  assert.equal(longErr.length, 200);
  assert.ok(longErr.endsWith('...'));

  assert.equal(svc.isUnavailableError({ statusCode: 404 }), true);
  assert.equal(svc.isUnavailableError(new Error('HTTP 404 release not found')), true);
  assert.equal(svc.isUnavailableError(new Error('ECONNRESET')), false);

  assert.deepEqual(svc.parsePublishEntry({ provider: 'github', owner: 'acme', repo: 'vault' }), { owner: 'acme', repo: 'vault' });
  assert.deepEqual(svc.parsePublishEntry('https://github.com/acme/vault.git'), { owner: 'acme', repo: 'vault' });
  // Feed injetado: a resolução não depende mais do `build.publish` real do repo.
  svc.readPublishConfig = () => ({ provider: 'github', owner: 'acme', repo: 'vault' });
  assert.deepEqual(svc.resolvePublishedRepository(), { owner: 'acme', repo: 'vault' });
  svc.readPublishConfig = () => null;
  assert.equal(svc.resolvePublishedRepository(), null);

  svc.handleUpdateError({ statusCode: 404, message: 'Not Found' });
  assert.equal(statuses.at(-1).state, 'unavailable');
  assert.ok(logs.some((l) => l.includes('404')));
});

test('AutoUpdaterService.checkForUpdates em modo dev emite checking e volta para idle', async () => {
  const statuses = [];
  const svc = new AutoUpdaterService();
  svc._app = { isPackaged: false, getVersion: () => '1.0.0' };
  svc._onStatus = (s) => statuses.push(s);

  const res = await svc.checkForUpdates();
  assert.equal(res.state, 'checking');
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(statuses.at(-1).state, 'idle');
});

test('ApiCredentialsStore valida credenciais e respeita prioridade config > TELEVAULT_* > TELEDISCO_*', () => {
  const validHash = 'a'.repeat(32);
  const envHash = 'b'.repeat(32);
  const legacyHash = 'c'.repeat(32);

  const store = new ApiCredentialsStore({
    env: {
      TELEVAULT_API_ID: '22222',
      TELEVAULT_API_HASH: envHash,
      TELEDISCO_API_ID: '33333',
      TELEDISCO_API_HASH: legacyHash,
    },
  });

  assert.throws(() => store.validate('abc', validHash), /api_id inválido/i);
  assert.throws(() => store.validate('12345', 'curto'), /api_hash inválido/i);
  assert.deepEqual(store.validate(' 12345 ', ` ${validHash.toUpperCase()} `), { apiId: '12345', apiHash: validHash });

  assert.deepEqual(store.resolve({ apiId: '11111', apiHash: validHash }), {
    apiId: '11111',
    apiHash: validHash,
    source: 'config',
  });
  assert.deepEqual(store.resolve({}), {
    apiId: '22222',
    apiHash: envHash,
    source: 'env',
  });

  const legacyOnly = new ApiCredentialsStore({
    env: { TELEDISCO_API_ID: '33333', TELEDISCO_API_HASH: legacyHash },
  });
  assert.deepEqual(legacyOnly.resolve(null), {
    apiId: '33333',
    apiHash: legacyHash,
    source: 'env',
  });

  const empty = new ApiCredentialsStore({ env: {} });
  assert.equal(empty.resolve(null), null);
});

test('VaultManager gerencia ciclo sem-cofre -> desbloqueado -> bloqueado e zera chave em clearKeys()', async () => {
  let cfg = {};
  const index = {
    meta: {},
    liveMeta() { return this.meta; },
    changed() {},
    saveNow() {},
    async flushSave() {},
  };
  let emitted = 0;
  let postUnlocked = 0;

  const vm = new VaultManager({
    getConfig: () => cfg,
    saveConfig: (next) => { cfg = next; },
    index,
    canRememberKey: true,
    hasPeer: () => false,
    backupNow: async () => {},
    audit() {},
    log() {},
    emit() { emitted++; },
    onPostUnlock: async () => { postUnlocked++; },
    getVaultState: () => ({ status: vm.status() }),
  });

  assert.equal(vm.status(), 'sem-cofre');

  const out = await vm.configure({ password: 'mestra-super-segura', remember: true });
  assert.equal(out.status, 'desbloqueado');
  assert.equal(vm.status(), 'desbloqueado');
  assert.ok(Buffer.isBuffer(vm.masterKey));
  assert.ok(cfg.masterKey);
  assert.equal(emitted, 1);
  assert.equal(postUnlocked, 1);

  const epochBefore = vm.vaultEpoch;
  const keyRef = vm.masterKey;
  vm.clearKeys();

  assert.equal(vm.masterKey, null);
  assert.equal(vm.vaultEpoch, epochBefore + 1);
  assert.equal(keyRef.every((b) => b === 0), true);
  assert.equal(cfg.masterKey, undefined);
  assert.equal(vm.status(), 'bloqueado');
});

test('TelemetryCollector resume índice, transferências, categorias e projeta atividade visível clonável', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-tel-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  assert.equal(formatDcLabel(2), 'DC2 Amsterdam');
  assert.equal(formatDcLabel(9), 'DC9');
  assert.equal(formatDcLabel(null), '—');
  assert.equal(classifyFileCategory('/a/foto.png'), 'fotos');
  assert.equal(classifyFileCategory('/a/video.mp4'), 'videos');
  assert.equal(classifyFileCategory('/a/doc.pdf'), 'docs');
  assert.equal(classifyFileCategory('/a/desconhecido.xyz'), 'outros');

  const nodes = new Map([
    ['/', { type: 'dir', path: '/' }],
    ['/Fotos', { type: 'dir', path: '/Fotos' }],
    ['/Fotos/2026', { type: 'dir', path: '/Fotos/2026' }],
    ['/Fotos/2026/a.jpg', { type: 'file', path: '/Fotos/2026/a.jpg' }],
    ['/Fotos/2026/b.pdf', { type: 'file', path: '/Fotos/2026/b.pdf' }],
  ]);

  const active = new Map([
    ['1', { id: '1', type: 'enviando', name: 'up.bin', path: '/up.bin', done: 100, total: 200, started: 1, speedBps: 1000, set() {} }],
    ['2', { id: '2', type: 'baixando', name: 'thumb.jpg', path: '/thumb.jpg', done: 1024, total: 2048, started: 2, speedBps: 500, set() {} }],
  ]);

  const collector = new TelemetryCollector();
  const snap = collector.collect({
    dataDir: dir,
    cacheDir: dir,
    cacheSizeGB: 5,
    index: { allNodes: () => [...nodes.values()] },
    status: 'montado',
    tg: { getDcId: () => 4, lastPingMs: 42 },
    webdavServer: { active, _uploadQueue: [{}] },
    isStopping: () => false,
    onChange: () => {},
  });

  assert.equal(snap.dcId, 4);
  assert.equal(snap.dcLabel, 'DC4 Amsterdam');
  assert.equal(snap.pingMs, 42);
  assert.equal(snap.maxFolderDepth, 2);
  assert.equal(snap.indexItemsCount, 4);
  assert.equal(snap.categories.fotos, 1);
  assert.equal(snap.categories.docs, 1);
  assert.equal(snap.transferSpeedBps, 1500);
  assert.equal(snap.queuedUploads, 1);
  assert.equal(snap.pendingSyncCount, 2);

  const visible = collector.visibleActivity({ active }, { atual: '/thumb.jpg' });
  assert.equal(visible.length, 1);
  assert.equal(visible[0].name, 'up.bin');
  assert.equal(visible[0].set, undefined);
});
