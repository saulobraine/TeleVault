'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AutoStartService } = require('../src/main/auto-start-service');
const { handleSalvarOpcoes } = require('../src/main/ipc/system-actions');
const { handleOpcoes } = require('../src/main/ipc/ipc-handlers');
const { attachWindowShowHandlers, shouldStartHidden } = require('../src/main/window-reveal');

function createFakeWindow() {
  const win = new EventEmitter();
  win.calls = [];
  win.webContents = new EventEmitter();
  win.isMinimized = () => false;
  win.isVisible = () => false;
  win.isDestroyed = () => false;
  win.restore = () => { win.calls.push('restore'); };
  win.show = () => { win.calls.push('show'); };
  win.focus = () => { win.calls.push('focus'); };
  return win;
}

function makeWin32Service(execFn) {
  const service = Object.create(AutoStartService.prototype);
  service._log = () => {};
  service._execFile = execFn;
  service._getExecFile = () => execFn;
  return service;
}

test('_applyWin32 formats reg add without double backslashes and quotes paths with spaces', async () => {
  const calls = [];
  const service = makeWin32Service(async (file, args) => {
    calls.push({ file, args });
    return { stdout: '' };
  });
  const origExecPath = process.execPath;
  Object.defineProperty(process, 'execPath', {
    value: 'C:\\Program Files\\TeleVault\\TeleVault.exe',
    configurable: true,
  });
  try {
    const enableRes = await service._applyWin32(true);
    assert.equal(enableRes.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, 'reg.exe');
    assert.deepEqual(calls[0].args, [
      'add',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'com.televault.app',
      '/t',
      'REG_SZ',
      '/d',
      '"C:\\Program Files\\TeleVault\\TeleVault.exe" --oculto',
      '/f',
    ]);
    assert.equal(calls[0].args[7].includes('C:\\\\Program Files'), false);

    const disableRes = await service._applyWin32(false);
    assert.equal(disableRes.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].file, 'reg.exe');
    assert.deepEqual(calls[1].args, [
      'delete',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'com.televault.app',
      '/f',
    ]);
  } finally {
    Object.defineProperty(process, 'execPath', {
      value: origExecPath,
      configurable: true,
    });
  }
});

test('_applyWin32 refuses to write HKCU Run when PORTABLE_EXECUTABLE_DIR is set', async () => {
  const calls = [];
  const service = makeWin32Service(async (file, args) => {
    calls.push({ file, args });
    return { stdout: '' };
  });
  const origPortableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  process.env.PORTABLE_EXECUTABLE_DIR = 'D:\\Portable\\TeleVault';
  try {
    const res = await service._applyWin32(true);
    assert.equal(res.ok, false);
    assert.equal(calls.length, 0);
  } finally {
    if (origPortableDir === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR;
    else process.env.PORTABLE_EXECUTABLE_DIR = origPortableDir;
  }
});

test('_getWin32State detects StartupApproved blocked vs allowed states', async () => {
  let approvedOutput = null;
  let runEnabled = true;
  const service = makeWin32Service(async (file, args) => {
    const keyArg = args[1] || '';
    if (keyArg.endsWith('CurrentVersion\\Run')) {
      if (!runEnabled) throw new Error('not found');
      return { stdout: '    com.televault.app    REG_SZ    "C:\\Program Files\\TeleVault\\TeleVault.exe" --oculto\r\n' };
    }
    if (keyArg.endsWith('StartupApproved\\Run')) {
      if (approvedOutput === null) throw new Error('not found');
      return { stdout: approvedOutput };
    }
    throw new Error(`Unexpected command: ${file} ${args.join(' ')}`);
  });

  // Allowed (0x02...)
  approvedOutput = '    com.televault.app    REG_BINARY    020000000000000000000000\r\n';
  assert.deepEqual(await service._getWin32State(), { enabled: true, blockedByWindows: false });

  // Blocked by Windows Task Manager (0x03...)
  approvedOutput = '    com.televault.app    REG_BINARY    030000001122334455667788\r\n';
  assert.deepEqual(await service._getWin32State(), { enabled: true, blockedByWindows: true });

  // No StartupApproved entry -> not blocked
  approvedOutput = null;
  assert.deepEqual(await service._getWin32State(), { enabled: true, blockedByWindows: false });

  // Run key absent -> disabled and not blocked
  runEnabled = false;
  approvedOutput = '    com.televault.app    REG_BINARY    030000001122334455667788\r\n';
  assert.deepEqual(await service._getWin32State(), { enabled: false, blockedByWindows: false });
});

test('handleSalvarOpcoes applies autoStart when provided and returns autoStartBloqueadoPeloWindows', async () => {
  const applyCalls = [];
  let blocked = true;
  const ctx = {
    engine: {
      saveOptions: async (o) => ({ autoStart: !!o.autoStart, autoMount: true }),
    },
    autoStart: {
      apply: (enabled) => {
        applyCalls.push(enabled);
        return { ok: true };
      },
      getState: () => ({ enabled: true, blockedByWindows: blocked }),
    },
  };

  const resEnable = await handleSalvarOpcoes(ctx, { autoStart: true });
  assert.deepEqual(applyCalls, [true]);
  assert.equal(resEnable.autoStart, true);
  assert.equal(resEnable.autoStartBloqueadoPeloWindows, true);

  blocked = false;
  const resDisable = await handleSalvarOpcoes(ctx, { autoStart: false });
  assert.deepEqual(applyCalls, [true, false]);
  assert.equal(resDisable.autoStart, false);
  assert.equal(resDisable.autoStartBloqueadoPeloWindows, false);

  await handleSalvarOpcoes(ctx, { autoMount: true });
  assert.deepEqual(applyCalls, [true, false]);
});

test('handleOpcoes queries ctx.autoStart.getState() and exposes autoStartBloqueadoPeloWindows', async () => {
  let state = { enabled: true, blockedByWindows: true };
  const ctx = {
    engine: {
      opcoes: async () => ({ autoStart: true, autoMount: true }),
    },
    autoStart: {
      getState: () => state,
    },
  };

  const resBlocked = await handleOpcoes(ctx);
  assert.equal(resBlocked.autoStart, true);
  assert.equal(resBlocked.autoStartBloqueadoPeloWindows, true);

  state = { enabled: true, blockedByWindows: false };
  const resAllowed = await handleOpcoes(ctx);
  assert.equal(resAllowed.autoStartBloqueadoPeloWindows, false);
});

test('shouldStartHidden and attachWindowShowHandlers suppress initial win.show() when --oculto is set', async () => {
  assert.equal(shouldStartHidden(['node', 'main.js', '--oculto']), true);
  assert.equal(shouldStartHidden(['node', 'main.js']), false);

  const win1 = createFakeWindow();
  let readyCalled = 0;
  attachWindowShowHandlers(win1, 5000, () => { readyCalled += 1; }, true);
  win1.emit('ready-to-show');
  assert.equal(readyCalled, 1);
  assert.deepEqual(win1.calls, []);

  const win2 = createFakeWindow();
  attachWindowShowHandlers(win2, 20, undefined, true);
  win2.webContents.emit('did-finish-load');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(win2.calls, []);
});

test('ApplicationBootstrap.start reconciles config.autoStart and respects --oculto on initial boot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-autostart-boot-'));
  const dataDir = path.join(tmpDir, 'TeleVault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ autoStart: true }), 'utf8');

  const createdWindows = [];
  const origLoad = Module._load;
  const origArgv = [...process.argv];
  const origApply = AutoStartService.prototype.apply;
  const applyCalls = [];

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.showCalls = 0;
      this.focusCalls = 0;
      this.webContents = Object.assign(new EventEmitter(), {
        send: () => {},
        setWindowOpenHandler: () => {},
        openDevTools: () => {},
      });
      createdWindows.push(this);
    }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isVisible() { return false; }
    isMaximized() { return false; }
    show() { this.showCalls += 1; }
    focus() { this.focusCalls += 1; }
    restore() {}
    loadFile() { return Promise.resolve(); }
  }
  FakeBrowserWindow.getAllWindows = () => createdWindows;

  const fakeElectron = {
    app: {
      whenReady: () => Promise.resolve(),
      setAppUserModelId: () => {},
      getPath: (name) => (name === 'userData' ? tmpDir : tmpDir),
      on: () => {},
      quit: () => {},
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle: () => {},
      on: () => {},
      removeListener: () => {},
    },
    shell: { openPath: async () => '' },
    nativeTheme: {},
    Menu: { setApplicationMenu: () => {} },
    safeStorage: { isEncryptionAvailable: () => false },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      on() {}
      destroy() {}
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  };

  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron;
    return origLoad.apply(this, arguments);
  };

  const mainDir = path.resolve(__dirname, '..', 'src', 'main');
  const savedCache = new Map();
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(mainDir)) {
      savedCache.set(key, require.cache[key]);
      delete require.cache[key];
    }
  }

  try {
    process.argv = [...origArgv, '--oculto'];
    const { AutoStartService: FreshAutoStartService } = require('../src/main/auto-start-service');
    FreshAutoStartService.prototype.apply = async function (enabled) {
      applyCalls.push(enabled);
      return { ok: true };
    };
    const { ApplicationBootstrap } = require('../src/main/application-bootstrap');

    class FakeEngine {
      constructor(opts) {
        this.config = opts.config;
        this.mounter = { letter: null, mode: null };
        this.index = {};
      }
      resume() { return Promise.resolve(); }
      state() { return {}; }
      vaultStatus() { return 'bloqueado'; }
      setNativeMount() {}
      setOnTransfersChanged() {}
      setUpdateStatus() {}
      setUpdateController() {}
      shutdown() { return Promise.resolve(); }
    }

    const boot = new ApplicationBootstrap(path.resolve(__dirname, '..'), FakeEngine);
    await boot.start();

    assert.deepEqual(applyCalls, [true]);
    assert.equal(createdWindows.length, 1);
    createdWindows[0].emit('ready-to-show');
    assert.equal(createdWindows[0].showCalls, 0);
    assert.equal(createdWindows[0].focusCalls, 0);
  } finally {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(mainDir)) delete require.cache[key];
    }
    for (const [key, mod] of savedCache.entries()) {
      require.cache[key] = mod;
    }
    Module._load = origLoad;
    process.argv = origArgv;
    AutoStartService.prototype.apply = origApply;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
