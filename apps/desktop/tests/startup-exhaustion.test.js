'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { CfApiManager } = require(path.join(ROOT, 'src/cfapi.js'));
const { createFolderStatusCallbacks } = require(path.join(ROOT, 'src/main/cfapi-helpers.js'));
const { mountDriveImpl } = require(path.join(ROOT, 'src/engine/engine-mount.js'));

function buildLargeIndexNodes(fileCount = 15200, folderCount = 650) {
  const nodes = [];
  const now = Date.now();
  for (let i = 0; i < folderCount; i++) {
    nodes.push({
      path: `/folder_${i}`,
      type: 'dir',
      size: 0,
      mtime: now - i,
    });
  }
  for (let i = 0; i < fileCount; i++) {
    nodes.push({
      path: `/file_${i}.bin`,
      type: 'file',
      size: 1024 * 1024,
      mtime: now - i,
    });
  }
  return nodes;
}

function makeCfApiHarness(nodes) {
  let listCalls = 0;
  const replies = [];
  const logs = [];
  const indexStore = {
    list(dir) {
      listCalls += 1;
      if (dir === '/' || dir === '') return nodes;
      return [];
    },
  };
  const manager = new CfApiManager({
    syncRootPath: 'C:/TeleVaultTest',
    indexStore,
    log: (...args) => logs.push(args.join(' ')),
  });
  manager.writeSidecarMessage = (msg) => {
    replies.push(msg);
  };
  return { manager, replies, logs, getListCalls: () => listCalls };
}

test('1) warmPlaceholderCache e _handleFetchPlaceholdersRpcDebounced suportam 15.000+ arquivos e 600+ pastas', async () => {
  const nodes = buildLargeIndexNodes(15200, 650);
  const totalExpected = 15200 + 650;
  const { manager, replies, getListCalls } = makeCfApiHarness(nodes);

  const warmStart = performance.now();
  manager.warmPlaceholderCache();
  const warmMs = performance.now() - warmStart;

  assert.equal(getListCalls(), 1, 'warmPlaceholderCache deve consultar indexStore.list uma vez');
  for (const key of ['|', '|*', '/|', '/|*']) {
    const cached = manager._fetchPlaceholdersCache.get(key);
    assert.ok(cached, `cache deve conter chave ${key}`);
    assert.equal(cached.entries.length, totalExpected);
  }

  // Limpa cache para exercitar o caminho chunked de _handleFetchPlaceholdersRpcDebounced
  manager._fetchPlaceholdersCache.clear();
  const rpcStart = performance.now();
  await manager._handleFetchPlaceholdersRpcDebounced({ reqId: 'req-15k', dir: '/', pattern: '*' });
  const rpcMs = performance.now() - rpcStart;

  assert.equal(replies.length, 1);
  assert.equal(replies[0].rpcReply, 'req-15k');
  assert.equal(replies[0].ok, true);
  assert.equal(replies[0].entries.length, totalExpected);
  assert.ok(warmMs < 2000, `warmPlaceholderCache levou ${warmMs.toFixed(1)}ms`);
  assert.ok(rpcMs < 2000, `_handleFetchPlaceholdersRpcDebounced levou ${rpcMs.toFixed(1)}ms`);
});

test('2) multiplos fetchPlaceholders concorrentes no SyncRoot com latencia controlada e zero timeout', async () => {
  const nodes = buildLargeIndexNodes(15200, 650);
  const { manager, replies, getListCalls } = makeCfApiHarness(nodes);

  const concurrency = 100;
  const latencies = [];
  const promises = [];

  for (let i = 0; i < concurrency; i++) {
    const reqId = `concurrent-${i}`;
    const start = performance.now();
    const p = manager
      ._handleFetchPlaceholdersRpcDebounced({ reqId, dir: '/', pattern: '*' })
      .then(() => {
        latencies.push(performance.now() - start);
      });
    promises.push(p);
  }

  await Promise.all(promises);

  const maxLatencyMs = Math.max(...latencies);
  assert.equal(replies.length, concurrency, 'todas as 100 chamadas devem responder');
  assert.ok(replies.every((r) => r.ok === true && r.entries.length === 15850));
  assert.equal(getListCalls(), 1, 'rajada concorrente deve coalescer para 1 listagem');
  assert.ok(maxLatencyMs < 2000, `latencia maxima (${maxLatencyMs.toFixed(1)}ms) excedeu watchdog de 2000ms`);
});

test('3) retorno 0x80070178 em CfSetInSyncState garante zero unhandledRejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const errors = [
      new Error('HRESULT 0x80070178: The file is not a cloud file.'),
      new Error('0x80070178: O arquivo não é um arquivo em nuvem.'),
    ];
    for (const err of errors) {
      const callbacks = createFolderStatusCallbacks(async () => {
        throw err;
      }, undefined, 'C:/TeleVaultTest');
      await assert.doesNotReject(() => callbacks.setInSyncState('C:/TeleVaultTest/pasta', true));
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0, 'nao pode haver unhandledRejection para 0x80070178');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('4) rajada de PUTs grandes pos-mount nao trava o event loop durante POST_MOUNT_STABILIZATION_MS', async () => {
  let drainTriggeredAt = 0;
  const mountStart = performance.now();

  const fakeEngine = {
    status: 'desbloqueado',
    _parando: false,
    _postMountStabilizationMs: 120,
    server: {},
    mounter: { letter: null },
    config: { mountPath: 'C:/TeleVaultTest' },
    _resumePromise: null,
    _indexLoadPromise: null,
    _nativeMount: {
      syncRootPath: 'C:/TeleVaultTest',
      async start() { return true; },
      async stop() {},
    },
    async _ensureServerForMount() {},
    vaultStatus() { return 'desbloqueado'; },
    _isNativeMounted() { return false; },
    _configuredMountMode() { return 'cfapi'; },
    log() {},
    _emit() {},
    _triggerVfsDrain() {
      drainTriggeredAt = performance.now();
    },
    state() {
      return { status: this.status };
    },
  };

  let maxLagMs = 0;
  let lastTick = performance.now();
  const intervalMs = 10;
  const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - intervalMs);
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, intervalMs);

  try {
    const state = await mountDriveImpl(fakeEngine);
    assert.equal(state.status, 'montado');

    // Simula rajada de 50 PUTs grandes (chunks assincronos de 4 MiB) pos-mount
    const putCount = 50;
    const putTasks = Array.from({ length: putCount }, async (_, idx) => {
      const buf = Buffer.allocUnsafe(1024 * 64);
      buf.writeUInt32LE(idx, 0);
      for (let chunk = 0; chunk < 4; chunk++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return buf.length;
    });

    const results = await Promise.all(putTasks);
    assert.equal(results.length, putCount);

    // Aguarda janela de estabilizacao concluir
    await new Promise((resolve) => setTimeout(resolve, 180));

    assert.ok(drainTriggeredAt > mountStart, '_triggerVfsDrain deve disparar apos estabilizacao');
    assert.ok(maxLagMs < 150, `event loop lag maximo (${maxLagMs.toFixed(1)}ms) muito alto`);
  } finally {
    clearInterval(lagTimer);
  }
});

test('5) fluxo resume() -> _triggerAutoMount() -> mountDriveImpl() offline e online sem zerar _resumePromise/_indexLoadPromise', async () => {
  const { resumeSession } = require(path.join(ROOT, 'src/engine/engine-auth.js'));

  const makeFlowEngine = (initialStatus, isOffline) => {
    const pendingResume = new Promise(() => {});
    const pendingIndex = new Promise(() => {});
    let autoMountCalls = 0;
    const engine = {
      status: initialStatus,
      _parando: false,
      _mountPromise: null,
      _resumePromise: pendingResume,
      _indexLoadPromise: pendingIndex,
      _postMountStabilizationMs: 0,
      config: {
        session: 'fake-session',
        channel: { id: '1', hash: 'h', title: 'Vault' },
        syncRootPath: 'C:/TeleVaultTest',
        autoMount: true,
      },
      server: { port: 48721, storage: null },
      mounter: { letter: null, mode: '', mountPath: '' },
      _nativeMount: {
        syncRootPath: 'C:/TeleVaultTest',
        setSyncRootPath() {},
        async start() { return true; },
        async stop() {},
      },
      tg: {
        sessionString: () => 'fake-session',
        me: async () => {
          if (isOffline) throw new Error('ETIMEDOUT');
          return { name: 'Tester', phone: '+5500000000' };
        },
        ensureChannel: async () => ({ id: '1', hash: 'h', title: 'Vault', created: false }),
      },
      vaultStatus: () => 'desbloqueado',
      _isNativeMounted: () => engine.status === 'montado',
      _configuredMountMode: () => 'cfapi',
      _ensureServerForMount: async () => {},
      _startServer: async () => {},
      _loadIndex: async () => {},
      _iniciarTimers: () => {},
      saveConfig: () => {},
      log() {},
      _emit() {},
      _triggerVfsDrain() {},
      _triggerAutoMount: async () => {
        autoMountCalls += 1;
        return mountDriveImpl(engine);
      },
      state: () => ({ status: engine.status }),
    };
    return { engine, pendingResume, pendingIndex, getAutoMountCalls: () => autoMountCalls };
  };

  // Offline: resumeSession() dispara _triggerAutoMount() -> mountDriveImpl() sem travar em _resumePromise/_indexLoadPromise
  const offline = makeFlowEngine('desconectado', true);
  await resumeSession(offline.engine).catch(() => {});
  const offlineState = await mountDriveImpl(offline.engine);
  assert.equal(offlineState.status, 'montado');
  assert.equal(offline.engine._resumePromise, offline.pendingResume, '_resumePromise nao deve ser zerado offline');
  assert.equal(offline.engine._indexLoadPromise, offline.pendingIndex, '_indexLoadPromise nao deve ser zerado offline');

  // Online: resumeSession() -> _triggerAutoMount() -> mountDriveImpl() monta sem travar
  const online = makeFlowEngine('conectado', false);
  await resumeSession(online.engine).catch(() => {});
  const onlineState = await mountDriveImpl(online.engine);
  assert.equal(onlineState.status, 'montado');
  assert.equal(online.engine._resumePromise, online.pendingResume, '_resumePromise nao deve ser zerado online');
  assert.equal(online.engine._indexLoadPromise, online.pendingIndex, '_indexLoadPromise nao deve ser zerado online');
});
