'use strict';
// Verbatim mold audit: handlers that RETURN { ok: false, error } bypass
// uiErrorMessage (only the thrown-error path is sanitized). Any such return
// built from exception text / tool output leaks raw paths to the renderer
// toast. Each case below feeds a synthetic failure whose message carries a
// marker path and asserts the UI copy is the fixed catalog text.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

const holder = {
  winfspExists: true,
  execFileMode: 'fail-with-output',
  shellOpenPathError: null,
  shellOpenPathResult: '',
  shellOpenExternalError: null,
  showItemError: null,
  savePath: null,
  logLines: [],
};

const fakeElectron = {
  app: {
    getPath: (name) => path.join(os.tmpdir(), 'tv-verbatim-' + name),
  },
  dialog: {
    showSaveDialog: async () => ({ filePath: holder.savePath }),
  },
  shell: {
    openPath: async () => {
      if (holder.shellOpenPathError) throw holder.shellOpenPathError;
      return holder.shellOpenPathResult;
    },
    showItemInFolder: () => {
      if (holder.showItemError) throw holder.showItemError;
    },
    openExternal: async () => {
      if (holder.shellOpenExternalError) throw holder.shellOpenExternalError;
    },
  },
  ipcMain: { handle: () => undefined },
};

const fakeChildProcess = {
  execFile: (cmd, _args, _options, callback) => {
    if (holder.execFileMode === 'throw') {
      throw new Error('spawn msiexec falhou em C:\\segredo\\winfsp.msi');
    }
    callback(new Error('Command failed: msiexec exit 1603'), '', 'msiexec: falha em C:\\segredo\\winfsp.msi');
  },
};

// The compiled ipc-handlers star-imports fs (__importStar copies properties
// at load time), so the existsSync wrapper must be installed BEFORE the
// module loads. It delegates to the real fs except for the bundled msi.
const originalExistsSync = fs.existsSync;
fs.existsSync = (candidate) => (
  String(candidate).includes('winfsp.msi') ? holder.winfspExists : originalExistsSync(candidate)
);

function loadFreshModules() {
  const targets = [
    'src/main/ipc/ipc-handlers.js',
    'src/main/ipc/system-actions.js',
    'src/main/drive-target-opener.js',
    'src/main/auto-start-service.js',
    'src/mount/win-process.js',
  ];
  for (const target of targets) delete require.cache[path.join(ROOT, target)];

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return fakeElectron;
    if (request === 'node:child_process') return fakeChildProcess;
    return originalLoad.apply(this, arguments);
  };
  try {
    return {
      DriveTargetOpener: require(path.join(ROOT, 'src/main/drive-target-opener.js')).DriveTargetOpener,
      AutoStartService: require(path.join(ROOT, 'src/main/auto-start-service.js')).AutoStartService,
      systemActions: require(path.join(ROOT, 'src/main/ipc/system-actions.js')),
      setupIpcHandlers: require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js')).setupIpcHandlers,
    };
  } finally {
    Module._load = originalLoad;
  }
}

const { DriveTargetOpener, AutoStartService, systemActions, setupIpcHandlers } = loadFreshModules();

function makeBlocker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-verbatim-'));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x', 'utf8');
  return blocker;
}

function mountedEngine(logs) {
  return {
    state: () => ({ mounted: { letter: 'T', mode: 'cfapi', mountPath: 'T:\\SyncRoot' } }),
    log: (...args) => logs.push(args.map(String).join(' ')),
  };
}

test('DriveTargetOpener.openDriveFile nao vaza texto de excecao com caminho para a UI', async () => {
  holder.shellOpenPathError = new Error('openPath falhou em C:\\segredo\\arquivo.jpg');
  try {
    const logs = [];
    const opener = new DriveTargetOpener(mountedEngine(logs));
    const res = await opener.openDriveFile('/Docs/arquivo.jpg');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível abrir o arquivo.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.shellOpenPathError = null;
  }
});

test('DriveTargetOpener.openDriveFolder nao vaza texto de excecao com caminho para a UI', async () => {
  holder.showItemError = new Error('showItemInFolder falhou em C:\\segredo\\pasta');
  try {
    const logs = [];
    const opener = new DriveTargetOpener(mountedEngine(logs));
    const res = await opener.openDriveFolder('/Docs/pasta');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível mostrar a pasta.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.showItemError = null;
  }
});

test('DriveTargetOpener.openMountPoint nao vaza texto de excecao com caminho para a UI', async () => {
  holder.shellOpenPathError = new Error('openPath falhou em C:\\segredo\\raiz');
  try {
    const logs = [];
    const opener = new DriveTargetOpener(mountedEngine(logs));
    const res = await opener.openMountPoint();
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível abrir a unidade.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.shellOpenPathError = null;
  }
});

test('AutoStartService._applyWin32 devolve copia fixa sem o texto da excecao', () => {
  const logs = [];
  const service = new AutoStartService((line) => logs.push(line));
  const childProcess = require('child_process');
  const originalExecSync = childProcess.execSync;
  childProcess.execSync = () => {
    throw new Error('reg add falhou em C:\\segredo\\Run');
  };
  try {
    const res = service._applyWin32(true);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível atualizar o auto-início.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    childProcess.execSync = originalExecSync;
  }
});

test('AutoStartService._applyLinux devolve copia fixa sem o texto da excecao', () => {
  const blocker = makeBlocker();
  const logs = [];
  const service = new AutoStartService((line) => logs.push(line));
  service._linuxAutostartDir = path.join(blocker, 'sub');
  service._desktopFilePath = path.join(blocker, 'sub', 'televault.desktop');
  const res = service._applyLinux(true);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Não foi possível atualizar o auto-início.');
  assert.ok(!String(res.error).includes('blocker'));
  assert.ok(logs.some((line) => line.includes('blocker')), 'log mantem o erro completo');
});

test('handleExportarLogs devolve copia fixa quando a escrita falha com caminho', async () => {
  const blocker = makeBlocker();
  holder.savePath = path.join(blocker, 'logs.txt');
  const logs = [];
  const ctx = {
    bootstrap: { _mainWindow: {} },
    engine: {
      state: () => ({ log: ['linha de log'] }),
      log: (...args) => logs.push(args.map(String).join(' ')),
    },
  };
  const res = await systemActions.handleExportarLogs(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Não foi possível exportar os logs.');
  assert.ok(!String(res.error).includes('blocker'));
  assert.ok(logs.some((line) => line.includes('blocker')), 'log mantem o erro completo');
});

test('handleAuditoriaExportar devolve copia fixa quando a escrita falha com caminho', async () => {
  const blocker = makeBlocker();
  holder.savePath = path.join(blocker, 'auditoria.json');
  const logs = [];
  const ctx = {
    bootstrap: { _mainWindow: {} },
    engine: {
      auditoriaEventos: () => [],
      log: (...args) => logs.push(args.map(String).join(' ')),
    },
  };
  const res = await systemActions.handleAuditoriaExportar(ctx, {});
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Não foi possível exportar a auditoria.');
  assert.ok(!String(res.error).includes('blocker'));
  assert.ok(logs.some((line) => line.includes('blocker')), 'log mantem o erro completo');
});

test('handleAbrirDados devolve copia fixa quando shell.openPath lanca com caminho', async () => {
  holder.shellOpenPathError = new Error('openPath lancou em C:\\segredo\\dados');
  try {
    const logs = [];
    const ctx = {
      engine: {
        state: () => ({ dataDir: 'C:\\segredo\\dados' }),
        log: (...args) => logs.push(args.map(String).join(' ')),
      },
    };
    const res = await systemActions.handleAbrirDados(ctx);
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível abrir a pasta de dados.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.shellOpenPathError = null;
  }
});

test('handleOpenLegacyProfileFolder devolve copia fixa sem a string de erro do SO', async () => {
  holder.shellOpenPathResult = 'Acesso negado ao abrir C:\\segredo\\perfil-anterior';
  try {
    const logs = [];
    const ctx = {
      bootstrap: { getLegacyUserDataPath: () => 'C:\\segredo\\perfil-anterior' },
      engine: { log: (...args) => logs.push(args.map(String).join(' ')) },
    };
    const res = await systemActions.handleOpenLegacyProfileFolder(ctx);
    assert.equal(res.opened, false);
    assert.equal(res.error, 'Não foi possível abrir a pasta do perfil anterior.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.shellOpenPathResult = '';
  }
});

function captureInstalarWinfsp() {
  const handlers = new Map();
  const ipc = { handle: (channel, fn) => handlers.set(channel, fn) };
  const engine = { log: (...args) => holder.logLines.push(args.map(String).join(' ')) };
  setupIpcHandlers(ipc, engine, {}, {}, {}, () => undefined);
  return handlers.get('instalarWinfsp');
}

test('instalarWinfsp sem bundle devolve copia fixa quando openExternal falha', async () => {
  holder.logLines = [];
  holder.winfspExists = false;
  holder.shellOpenExternalError = new Error('openExternal falhou em C:\\segredo\\browser');
  try {
    const invoke = captureInstalarWinfsp();
    const res = await invoke({});
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível abrir a página do WinFsp.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(holder.logLines.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.shellOpenExternalError = null;
    holder.winfspExists = true;
  }
});

test('instalarWinfsp com saida do msiexec devolve copia fixa, nao a saida da ferramenta', async () => {
  holder.logLines = [];
  holder.winfspExists = true;
  holder.execFileMode = 'fail-with-output';
  const invoke = captureInstalarWinfsp();
  const res = await invoke({});
  assert.equal(res.ok, false);
  assert.equal(res.error, 'msiexec falhou.');
  assert.ok(!String(res.error).includes('segredo'));
  assert.ok(holder.logLines.some((line) => line.includes('segredo')), 'log mantem a saida completa do msiexec');
});

test('instalarWinfsp com excecao ao lancar o msiexec devolve copia fixa sem o texto da excecao', async () => {
  holder.logLines = [];
  holder.winfspExists = true;
  holder.execFileMode = 'throw';
  try {
    const invoke = captureInstalarWinfsp();
    const res = await invoke({});
    assert.equal(res.ok, false);
    assert.equal(res.error, 'Não foi possível instalar o WinFsp.');
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(holder.logLines.some((line) => line.includes('segredo')), 'log mantem o erro completo');
  } finally {
    holder.execFileMode = 'fail-with-output';
  }
});
