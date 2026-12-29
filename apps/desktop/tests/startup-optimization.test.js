const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { mountDriveImpl } = require('../src/engine/engine-mount');
const { afterLoginFlow } = require('../src/engine/engine-auth');
const { CfApiManager } = require('../src/cfapi');
const { createFolderStatusCallbacks } = require('../src/main/cfapi-helpers');

function makeFakeEngine(overrides = {}) {
  const logs = [];
  let vfsDrainCalls = 0;
  let emitCalls = 0;
  const engine = {
    status: 'conectado',
    _parando: false,
    _mountPromise: null,
    _resumePromise: null,
    _indexLoadPromise: null,
    _postMountStabilizationMs: 0,
    config: {
      session: 'fake-session',
      channel: { id: '1', hash: 'h', title: 'Vault' },
      syncRootPath: 'C:\\FakeSyncRoot',
    },
    server: { port: 48721, storage: null },
    mounter: { letter: '', mode: '', mountPath: '' },
    _nativeMount: {
      syncRootPath: 'C:\\FakeSyncRoot',
      setSyncRootPath: () => {},
      start: async () => true,
      stop: async () => {},
    },
    tg: {
      sessionString: () => 'fake-session',
      me: async () => ({ name: 'Tester', phone: '+5500000000' }),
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
    log: (...args) => logs.push(args.join(' ')),
    _emit: () => { emitCalls += 1; },
    _triggerVfsDrain: () => { vfsDrainCalls += 1; },
    _triggerAutoMount: async () => {},
    state: () => ({ status: engine.status }),
    ...overrides,
  };
  return {
    engine,
    logs,
    getVfsDrainCalls: () => vfsDrainCalls,
    getEmitCalls: () => emitCalls,
  };
}

describe('startup optimization', () => {
  it('mountDriveImpl mounts offline without awaiting _resumePromise or _indexLoadPromise', async () => {
    const neverResolving = new Promise(() => {});
    const { engine } = makeFakeEngine({
      status: 'desconectado',
      _resumePromise: neverResolving,
      _indexLoadPromise: neverResolving,
    });

    const result = await mountDriveImpl(engine);
    assert.equal(engine.status, 'montado');
    assert.deepEqual(result, { status: 'montado' });
  });

  it('mountDriveImpl delays _triggerVfsDrain when _postMountStabilizationMs > 0', async () => {
    const { engine, getVfsDrainCalls } = makeFakeEngine({
      _postMountStabilizationMs: 30,
    });

    await mountDriveImpl(engine);
    assert.equal(getVfsDrainCalls(), 0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(getVfsDrainCalls(), 1);
  });

  it('afterLoginFlow -> _triggerAutoMount -> mountDriveImpl skips premature _triggerVfsDrain', async () => {
    let autoMountTriggered = false;
    let resolveAutoMount;
    const autoMountDone = new Promise((resolve) => { resolveAutoMount = resolve; });
    const { engine, getVfsDrainCalls } = makeFakeEngine({
      _postMountStabilizationMs: 40,
      onLoggedIn: async () => {
        await mountDriveImpl(engine);
      },
      _triggerAutoMount: async () => {
        autoMountTriggered = true;
        await engine.onLoggedIn();
        resolveAutoMount();
      },
    });

    await afterLoginFlow(engine);
    await autoMountDone;
    assert.equal(autoMountTriggered, true);
    assert.equal(engine.status, 'montado');
    assert.equal(getVfsDrainCalls(), 0);

    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(getVfsDrainCalls(), 1);
  });

  it('CfApiManager.start warms placeholder cache before and after registerSyncRoot', async () => {
    const events = [];
    const manager = new CfApiManager({
      syncRootPath: 'C:\\FakeSyncRoot',
      indexStore: {
        list: () => [],
      },
      log: () => {},
    });

    manager.launchSidecar = async () => { events.push('launchSidecar'); };
    manager.waitForReady = async () => { events.push('waitForReady'); };
    const origWarm = manager.warmPlaceholderCache.bind(manager);
    manager.warmPlaceholderCache = () => {
      events.push('warmPlaceholderCache');
      origWarm();
    };
    manager.registerSyncRoot = async () => { events.push('registerSyncRoot'); };

    await manager.start();

    assert.deepEqual(events, [
      'launchSidecar',
      'waitForReady',
      'warmPlaceholderCache',
      'registerSyncRoot',
      'warmPlaceholderCache',
    ]);
    assert.ok(manager._fetchPlaceholdersCache.has('|'));
    assert.ok(manager._fetchPlaceholdersCache.has('|*'));
  });

  it('createFolderStatusCallbacks treats CfSetInSyncState 0x80070178 as recoverable', async () => {
    const callbacks = createFolderStatusCallbacks(async () => {
      throw new Error('HRESULT 0x80070178: The file is not a cloud file');
    }, undefined, 'C:\\FakeSyncRoot');

    await assert.doesNotReject(async () => {
      await callbacks.setInSyncState('C:\\FakeSyncRoot\\folder', true);
    });
  });
});
