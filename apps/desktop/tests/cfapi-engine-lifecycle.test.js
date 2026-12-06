'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { Engine } = require('../src/engine');

function createFakeNativeMount(initialSyncRoot = 'C:\\Users\\admin\\TeleVault') {
  const calls = [];
  const controller = {
    running: false,
    starting: false,
    syncRootPath: initialSyncRoot,
    shouldStartSucceed: true,
    onStartHook: null,
    async start() {
      calls.push({ op: 'start', syncRootPath: controller.syncRootPath });
      controller.starting = true;
      if (controller.onStartHook) await controller.onStartHook(controller);
      controller.starting = false;
      if (!controller.shouldStartSucceed) return false;
      controller.running = true;
      return true;
    },
    async stop() {
      calls.push({ op: 'stop', syncRootPath: controller.syncRootPath });
      controller.starting = false;
      controller.running = false;
    },
    setSyncRootPath(nextPath) {
      calls.push({ op: 'setSyncRootPath', syncRootPath: nextPath });
      controller.syncRootPath = nextPath;
    },
  };
  return { controller, calls };
}

function attachMounterSpy(engine) {
  const calls = [];
  engine.mounter.mount = async (opts) => {
    calls.push({ op: 'rclone_mount', opts: { ...opts } });
    engine.mounter.letter = opts.letter || 'T';
    engine.mounter.mode = 'rclone';
    engine.mounter.mountPath = `${engine.mounter.letter}:\\`;
    return { letter: engine.mounter.letter, mode: 'rclone', mountPath: engine.mounter.mountPath };
  };
  engine.mounter.unmount = async () => {
    calls.push({ op: 'rclone_unmount', letter: engine.mounter.letter });
    engine.mounter.letter = null;
    engine.mounter.mode = null;
    engine.mounter.mountPath = null;
  };
  return calls;
}

async function createTestEngine(t, config = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-cfapi-engine-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config,
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine.vaultConfigurar({ password: 'senha-teste-cfapi-lifecycle' });
  await engine._startServer();
  engine.user = { id: '1', name: 'Teste', username: 'teste', phone: '' };
  engine.status = 'conectado';
  return { engine, dir };
}

test('Engine.state() expoe mounted e mounting refletindo NativeMountController (CfApi) quando ativo', async (t) => {
  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);

  let state = engine.state();
  assert.equal(state.mounted, null);
  assert.equal(state.mounting, false);
  assert.equal(state.mountMode, 'cfapi');
  assert.equal(state.syncRootPath, syncRoot);

  controller.starting = true;
  state = engine.state();
  assert.equal(state.mounting, true);
  assert.equal(state.mounted, null);

  controller.starting = false;
  controller.running = true;
  state = engine.state();
  assert.equal(state.mounting, false);
  assert.deepEqual(state.mounted, { letter: '', mode: 'cfapi', mountPath: syncRoot });
});

test('Engine.mount() e unmount() respeitam config.mountMode === cfapi sem invocar rclone', async (t) => {
  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller, calls: nativeCalls } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);
  const rcloneCalls = attachMounterSpy(engine);

  await engine.mount('T');
  assert.equal(nativeCalls.some((c) => c.op === 'start'), true);
  assert.equal(rcloneCalls.length, 0);
  assert.equal(engine.status, 'montado');
  assert.deepEqual(engine.state().mounted, { letter: '', mode: 'cfapi', mountPath: syncRoot });

  await engine.unmount();
  assert.equal(nativeCalls.some((c) => c.op === 'stop'), true);
  assert.equal(engine.state().mounted, null);
  assert.equal(engine.status, 'conectado');
});

test('vaultBloquear para CfApiRuntime imediatamente quando montado em modo cfapi', async (t) => {
  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller, calls: nativeCalls } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);

  await engine.mount();
  assert.equal(controller.running, true);

  const vaultState = await engine.vaultBloquear();
  assert.equal(vaultState.status, 'bloqueado');
  assert.equal(controller.running, false);
  assert.equal(nativeCalls.some((c) => c.op === 'stop'), true);
  assert.equal(engine.state().mounted, null);
});

test('vaultBloquear durante start() em andamento cancela montagem cfapi sem deixar montado', async (t) => {
  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller, calls } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);

  controller.onStartHook = async () => {
    await engine.vaultBloquear();
  };

  await assert.rejects(engine.mount(), /Montagem cancelada/);
  assert.equal(controller.running, false);
  assert.equal(calls.some((c) => c.op === 'stop'), true);
  assert.equal(engine.state().mounted, null);
});

test('vaultBloquear concorrente enquanto start() aguarda sidecar resolve sem esperar start()', async (t) => {
  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller, calls } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);

  let releaseStart;
  let markStarted;
  const startEntered = new Promise((resolve) => { markStarted = resolve; });
  controller.onStartHook = () => new Promise((resolve) => {
    releaseStart = resolve;
    markStarted();
  });

  const mountPromise = engine.mount();
  await startEntered;

  const lockState = await engine.vaultBloquear();
  assert.equal(lockState.status, 'bloqueado');
  assert.equal(calls.some((c) => c.op === 'stop'), true);

  releaseStart();
  await assert.rejects(mountPromise, /Montagem cancelada/);
  assert.equal(controller.running, false);
  assert.equal(engine.state().mounted, null);
});

test('logout para CfApiRuntime imediatamente via shutdown', async (t) => {
  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller, calls: nativeCalls } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);

  await engine.mount();
  assert.equal(controller.running, true);

  await engine.logout();
  assert.equal(controller.running, false);
  assert.equal(nativeCalls.some((c) => c.op === 'stop'), true);
  assert.equal(engine.status, 'desconectado');
});

test('saveOptions aplica ciclo de vida limpo ao trocar modoMontagem e syncRootPath', async (t) => {
  const initialRoot = 'C:\\Users\\admin\\TeleVault';
  const nextRoot = 'D:\\Nuvem\\TeleVault';
  const { controller, calls: nativeCalls } = createFakeNativeMount(initialRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'rclone', syncRootPath: initialRoot });
  engine.setNativeMount(controller);
  const rcloneCalls = attachMounterSpy(engine);

  await engine.mount('T');
  assert.equal(engine.state().mounted.mode, 'rclone');

  // rclone -> cfapi
  await engine.saveOptions({ modoMontagem: 'cfapi', syncRootPath: initialRoot });
  assert.equal(rcloneCalls.some((c) => c.op === 'rclone_unmount'), true);
  assert.equal(controller.running, true);
  assert.deepEqual(engine.state().mounted, { letter: '', mode: 'cfapi', mountPath: initialRoot });

  // cfapi syncRootPath change while mounted
  await engine.saveOptions({ modoMontagem: 'cfapi', syncRootPath: nextRoot });
  const stopIdx = nativeCalls.findIndex((c) => c.op === 'stop');
  const setPathIdx = nativeCalls.findIndex((c) => c.op === 'setSyncRootPath' && c.syncRootPath === nextRoot);
  const restartIdx = nativeCalls.findLastIndex((c) => c.op === 'start' && c.syncRootPath === nextRoot);
  assert.ok(stopIdx >= 0, 'Deve parar CfApi antigo antes de trocar syncRootPath');
  assert.ok(setPathIdx > stopIdx, 'Deve atualizar syncRootPath apos parar');
  assert.ok(restartIdx > setPathIdx, 'Deve reiniciar CfApi no novo syncRootPath');
  assert.deepEqual(engine.state().mounted, { letter: '', mode: 'cfapi', mountPath: nextRoot });

  // cfapi -> rclone
  await engine.saveOptions({ modoMontagem: 'rclone' });
  assert.equal(controller.running, false);
  assert.equal(engine.state().mounted.mode, 'rclone');
});

test('ipc-handlers: montar, desmontar, vaultBloquear, sair e salvarOpcoes respeitam cfapi e validam syncRootPath', async (t) => {
  const ipcPath = path.join(ROOT_PATH, 'src/main/ipc/ipc-handlers.js');
  const handlers = new Map();
  const mockIpc = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const mockElectron = {
    ipcMain: mockIpc,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { openPath: async () => '', openExternal: async () => {} },
    app: { getPath: () => 'C:\\Users\\admin' },
  };

  const origLoad = Module._load;
  delete require.cache[ipcPath];
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  let setupIpcHandlers;
  try {
    ({ setupIpcHandlers } = require(ipcPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[ipcPath];
  }

  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const { controller } = createFakeNativeMount(syncRoot);
  const { engine } = await createTestEngine(t, { mountMode: 'cfapi', syncRootPath: syncRoot });
  engine.setNativeMount(controller);
  attachMounterSpy(engine);

  setupIpcHandlers(
    mockIpc,
    engine,
    { openMountPoint: async () => ({ ok: true }), openDriveFile: async () => ({ ok: true }), openDriveFolder: async () => ({ ok: true }) },
    { getState: async () => ({ enabled: false }), apply: async () => ({ ok: true }) },
    {},
    () => {},
  );

  const invalidRes = await handlers.get('salvarOpcoes')({}, { syncRootPath: 'C:\\TeleVault' });
  assert.equal(invalidRes.ok, false, 'salvarOpcoes deve rejeitar SyncRoot invalido na raiz da unidade');

  const invalidX86Res = await handlers.get('salvarOpcoes')({}, { syncRootPath: 'C:\\Program Files (x86)\\TeleVault\\SyncRoot' });
  assert.equal(invalidX86Res.ok, false, 'salvarOpcoes deve rejeitar Program Files (x86)');

  const nonStringNumRes = await handlers.get('salvarOpcoes')({}, { syncRootPath: 12345 });
  assert.equal(nonStringNumRes.ok, false, 'salvarOpcoes deve rejeitar syncRootPath numerico');

  const nonStringObjRes = await handlers.get('salvarOpcoes')({}, { syncRootPath: { path: 'C:\\Users\\admin\\TeleVault' } });
  assert.equal(nonStringObjRes.ok, false, 'salvarOpcoes deve rejeitar syncRootPath objeto');

  const blankRes = await handlers.get('salvarOpcoes')({}, { syncRootPath: '   ' });
  assert.equal(blankRes.ok, false, 'salvarOpcoes deve rejeitar syncRootPath apenas com espacos');

  await assert.rejects(engine.saveOptions({ syncRootPath: { bad: true } }), /SyncRoot/);
  await assert.rejects(engine.saveOptions({ syncRootPath: 42 }), /SyncRoot/);

  const mountRes = await handlers.get('montar')({}, 'T');
  assert.equal(mountRes.ok, true);
  assert.equal(controller.running, true);

  const lockRes = await handlers.get('vaultBloquear')({});
  assert.equal(lockRes.ok, true);
  assert.equal(controller.running, false);

  await engine.vaultDesbloquear({ password: 'senha-teste-cfapi-lifecycle' });
  await handlers.get('montar')({}, 'T');
  assert.equal(controller.running, true);

  const unmountRes = await handlers.get('desmontar')({});
  assert.equal(unmountRes.ok, true);
  assert.equal(controller.running, false);

  await handlers.get('montar')({}, 'T');
  assert.equal(controller.running, true);
  const logoutRes = await handlers.get('sair')({});
  assert.equal(logoutRes.ok, true);
  assert.equal(controller.running, false);
});

test('ApplicationBootstrap._syncTrayStatus envia mode=cfapi e syncRootPath mesmo quando CfApi esta desconectado', () => {
  const bootstrapPath = path.join(ROOT_PATH, 'src/main/application-bootstrap.js');
  const mockElectron = {
    app: { on() {}, whenReady: () => Promise.resolve(), getPath: () => 'C:\\Users\\admin', setAppUserModelId() {}, quit() {} },
    BrowserWindow: class {},
    ipcMain: { handle() {} },
    dialog: {},
    shell: {},
    nativeTheme: {},
    Menu: { setApplicationMenu() {} },
  };

  const origLoad = Module._load;
  delete require.cache[bootstrapPath];
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  let ApplicationBootstrap;
  try {
    ({ ApplicationBootstrap } = require(bootstrapPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[bootstrapPath];
  }

  const trayStatuses = [];
  const fakeSyncRoot = 'C:\\Users\\admin\\TeleVault';
  const bootstrap = new ApplicationBootstrap(ROOT_PATH, class {});
  bootstrap._tray = {
    setStatus(status) {
      trayStatuses.push(status);
    },
  };
  bootstrap._engine = {
    config: { mountMode: 'cfapi', syncRootPath: fakeSyncRoot },
    mounter: { letter: null, mode: null },
  };
  bootstrap._cfapi = {
    running: false,
    syncRootPath: fakeSyncRoot,
  };

  bootstrap._syncTrayStatus();
  assert.deepEqual(trayStatuses, [{
    mounted: false,
    mode: 'cfapi',
    syncRootPath: fakeSyncRoot,
  }]);
});

const ROOT_PATH = path.resolve(__dirname, '..');
