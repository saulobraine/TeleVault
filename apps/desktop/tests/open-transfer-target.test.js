'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadPreloadWithMockElectron() {
  const preloadPath = path.join(ROOT, 'preload.js');
  const exposed = {};
  const invoked = [];

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        exposed[name] = api;
      },
    },
    ipcRenderer: {
      invoke(channel, ...args) {
        invoked.push({ channel, args });
        return Promise.resolve({ ok: true });
      },
      on() {},
    },
  };

  const origLoad = Module._load;
  delete require.cache[preloadPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  try {
    require(preloadPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[preloadPath];
  }

  return { api: exposed.api, invoked };
}

async function loadMainIpcHandlers({ mountedLetter = 'T' } = {}) {
  const mainPath = path.join(ROOT, 'main.js');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-main-test-'));
  const handlers = new Map();
  const shellCalls = { openPath: [], showItemInFolder: [] };

  const mockEngine = {
    mounter: { letter: mountedLetter, mode: mountedLetter ? 'rclone' : null },
    server: null,
    state() {
      return { mounted: mountedLetter ? { letter: mountedLetter, mode: 'rclone' } : null, activity: [] };
    },
    log() {},
    setUpdateStatus() {},
    async start() { return false; },
    async resume() { return false; },
    refreshLetters() {},
    async shutdown() {},
  };

  const mockElectron = {
    app: {
      isPackaged: false,
      getPath(name) {
        if (name === 'userData') return userDataDir;
        return userDataDir;
      },
      getVersion() { return '1.0.0'; },
      setAppUserModelId() {},
      requestSingleInstanceLock() { return true; },
      whenReady() { return Promise.resolve(); },
      on() {},
      quit() {},
      setLoginItemSettings() {},
      getLoginItemSettings() { return { openAtLogin: false }; },
    },
    BrowserWindow: class MockBrowserWindow {
      constructor() {
        this.webContents = { send() {}, on() {}, setWindowOpenHandler() {} };
      }
      loadFile() { return Promise.resolve(); }
      on() {}
      once() {}
      show() {}
      focus() {}
      isMinimized() { return false; }
      restore() {}
      isDestroyed() { return false; }
      isMaximized() { return false; }
      minimize() {}
      maximize() {}
      unmaximize() {}
      close() {}
    },
    ipcMain: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    },
    shell: {
      openPath(target) {
        shellCalls.openPath.push(target);
        return Promise.resolve('');
      },
      showItemInFolder(target) {
        shellCalls.showItemInFolder.push(target);
      },
    },
    Tray: class MockTray {
      setToolTip() {}
      setContextMenu() {}
      on() {}
      destroy() {}
    },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    Notification: class MockNotification {
      static isSupported() { return false; }
      show() {}
    },
    dialog: {
      showMessageBox: async () => ({ response: 0 }),
      showSaveDialog: async () => ({ canceled: true }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    },
    safeStorage: {
      isEncryptionAvailable: () => false,
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
    },
  };

  // IPC handlers now live in ApplicationBootstrap._registerIpc() -> setupIpcHandlers
  // (main.ts only bootstraps). Exercise the real registration path with a mock ipcMain
  // instead of assuming main.js registers them synchronously.
  const origLoad = Module._load;
  const ipcPath = path.join(ROOT, 'src/main/ipc/ipc-handlers.js');
  const openerPath = path.join(ROOT, 'src/main/drive-target-opener.js');
  delete require.cache[ipcPath];
  delete require.cache[openerPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  let setupIpcHandlers;
  let DriveTargetOpener;
  try {
    ({ setupIpcHandlers } = require(ipcPath));
    ({ DriveTargetOpener } = require(openerPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[ipcPath];
    delete require.cache[openerPath];
  }

  setupIpcHandlers(
    mockElectron.ipcMain,
    mockEngine,
    new DriveTargetOpener(mockEngine),
    { getState: async () => ({ enabled: false }), apply: async () => ({ ok: true }) },
    {},
    () => {},
  );

  const cleanup = () => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  };

  return { handlers, shellCalls, mockEngine, cleanup };
}

function createRendererHarness() {
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
  const scriptPaths = [...html.matchAll(/<script\s+(?:type="module"\s+)?src="([^"]+)"/g)].map((m) => m[1]);

  const byId = new Map();
  const makeClassList = (el) => ({
    add(...tokens) {
      const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
      for (const t of tokens) if (t) set.add(t);
      el.className = [...set].join(' ');
    },
    remove(...tokens) {
      const drop = new Set(tokens);
      el.className = String(el.className || '').split(/\s+/).filter((c) => c && !drop.has(c)).join(' ');
    },
    toggle(token, force) {
      const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
      const next = force === undefined ? !set.has(token) : Boolean(force);
      if (next) set.add(token);
      else set.delete(token);
      el.className = [...set].join(' ');
      return next;
    },
    contains(token) {
      return String(el.className || '').split(/\s+/).includes(token);
    },
  });

  function createEl(tagName, id = '') {
    const el = {
      tagName: String(tagName || 'div').toLowerCase(),
      id,
      className: '',
      children: [],
      parentElement: null,
      style: {},
      dataset: {},
      attributes: new Map(),
      listeners: new Map(),
      textContent: '',
      title: '',
      type: '',
      value: '',
      disabled: false,
      onclick: null,
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
      addEventListener(evt, fn) {
        if (!this.listeners.has(evt)) this.listeners.set(evt, []);
        this.listeners.get(evt).push(fn);
      },
      appendChild(child) {
        if (!child) return child;
        if (child.tagName === '#fragment') {
          for (const c of child.children) this.appendChild(c);
          return child;
        }
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) this.appendChild(n);
      },
      replaceChildren(...nodes) {
        this.children = [];
        this.append(...nodes);
      },
      click() {
        if (typeof this.onclick === 'function') this.onclick({ currentTarget: this, target: this });
        for (const fn of this.listeners.get('click') || []) {
          fn({ currentTarget: this, target: this });
        }
      },
      querySelectorAll() { return []; },
      querySelector() { return null; },
      closest() { return null; },
    };
    el.classList = makeClassList(el);
    if (id) byId.set(id, el);
    return el;
  }

  for (const m of html.matchAll(/<([a-zA-Z0-9-]+)[^>]*\bid="([^"]+)"/g)) {
    createEl(m[1], m[2]);
  }

  const apiCalls = { openDriveFile: [], openDriveFolder: [] };
  let stateListener = null;

  const mockApi = new Proxy({
    estado: async () => ({ ok: true, data: { status: 'montado', vault: { status: 'desbloqueado' }, mounted: { letter: 'T', mode: 'rclone' }, stats: { files: 1, dirs: 0, bytes: 2048 }, activity: [], transferHistory: [] } }),
    aoMudarEstado: (cb) => { stateListener = cb; },
    aoErro: () => {},
    aoIntegridade: () => {},
    opcoes: async () => ({ ok: true, data: {} }),
    letras: async () => ({ ok: true, data: ['T'] }),
    conversas: async () => ({ ok: true, data: [] }),
    auditEvents: async () => ({ ok: true, data: [] }),
    checkForUpdates: async () => ({ ok: true, data: { state: 'idle' } }),
    openDriveFile: async (relPath) => {
      apiCalls.openDriveFile.push(relPath);
      return { ok: true };
    },
    openDriveFolder: async (relPath) => {
      apiCalls.openDriveFolder.push(relPath);
      return { ok: true };
    },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return async () => ({ ok: true, data: null });
    },
  });

  const documentObj = {
    getElementById(id) { return byId.get(id) || createEl('div', id); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    createElement(tag) { return createEl(tag); },
    createElementNS(_ns, tag) { return createEl(tag); },
    createDocumentFragment() { return createEl('#fragment'); },
    addEventListener() {},
  };

  const sandbox = {
    window: null,
    document: documentObj,
    api: mockApi,
    navigator: { clipboard: { writeText: async () => {} } },
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Date,
    Math,
    URL,
    HTMLElement: function HTMLElement() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of scriptPaths) {
    const src = fs.readFileSync(path.join(ROOT, 'renderer', rel), 'utf8');
    vm.runInContext(src, sandbox, { filename: `renderer/${rel}` });
  }

  return {
    byId,
    apiCalls,
    emitState(state) {
      if (stateListener) stateListener(state);
    },
  };
}

function collectButtons(node, acc = []) {
  if (!node) return acc;
  if (node.tagName === 'button') acc.push(node);
  for (const child of node.children || []) collectButtons(child, acc);
  return acc;
}

test('preload expõe openDriveFile e openDriveFolder no window.api', () => {
  const { api, invoked } = loadPreloadWithMockElectron();

  assert.equal(typeof api.openDriveFile, 'function', 'api.openDriveFile deve estar exposto em preload.js');
  assert.equal(typeof api.openDriveFolder, 'function', 'api.openDriveFolder deve estar exposto em preload.js');

  api.openDriveFile('/Docs/relatorio.pdf');
  api.openDriveFolder('/Docs/relatorio.pdf');

  assert.deepEqual(invoked, [
    { channel: 'openDriveFile', args: ['/Docs/relatorio.pdf'] },
    { channel: 'openDriveFolder', args: ['/Docs/relatorio.pdf'] },
  ]);
});

test('main.js valida caminho relativo (rejeita ..) e diferencia openDriveFile (shell.openPath) vs openDriveFolder (shell.showItemInFolder)', async (t) => {
  const ctx = await loadMainIpcHandlers({ mountedLetter: 'T' });
  t.after(ctx.cleanup);

  const openFileHandler = ctx.handlers.get('openDriveFile');
  const openFolderHandler = ctx.handlers.get('openDriveFolder');

  assert.equal(typeof openFileHandler, 'function', 'Handler IPC openDriveFile deve ser registrado em main.js');
  assert.equal(typeof openFolderHandler, 'function', 'Handler IPC openDriveFolder deve ser registrado em main.js');

  const traversalRes1 = await openFileHandler({}, '../segredo.txt');
  assert.equal(traversalRes1.ok, false, 'openDriveFile deve rejeitar path traversal com ..');

  const traversalRes2 = await openFolderHandler({}, 'Pasta/../../Windows/win.ini');
  assert.equal(traversalRes2.ok, false, 'openDriveFolder deve rejeitar path traversal com ..');

  assert.equal(ctx.shellCalls.openPath.length, 0, 'shell.openPath não deve ser chamado em caminho inválido');
  assert.equal(ctx.shellCalls.showItemInFolder.length, 0, 'shell.showItemInFolder não deve ser chamado em caminho inválido');

  // DriveTargetOpener joins with win32 separators on Windows and posix elsewhere,
  // so the expected path has to follow the host platform.
  const expectedFile = process.platform === 'win32'
    ? /^T:\\Pasta\\Subpasta\\relatorio\.pdf$/i
    : /^T:\/Pasta\/Subpasta\/relatorio\.pdf$/;

  const okFile = await openFileHandler({}, '/Pasta/Subpasta/relatorio.pdf');
  assert.equal(okFile.ok, true);
  assert.equal(ctx.shellCalls.openPath.length, 1);
  assert.match(ctx.shellCalls.openPath[0], expectedFile);
  assert.equal(ctx.shellCalls.showItemInFolder.length, 0);

  const okFolder = await openFolderHandler({}, '/Pasta/Subpasta/relatorio.pdf');
  assert.equal(okFolder.ok, true);
  assert.equal(ctx.shellCalls.showItemInFolder.length, 1);
  assert.match(ctx.shellCalls.showItemInFolder[0], expectedFile);
  assert.equal(ctx.shellCalls.openPath.length, 1);
});

test('UI renderiza botões de abrir arquivo e abrir pasta em itens concluídos e dispara api.openDriveFile / api.openDriveFolder', () => {
  const { byId, apiCalls, emitState } = createRendererHarness();

  emitState({
    status: 'montado',
    vault: { status: 'desbloqueado' },
    mounted: { letter: 'T', mode: 'rclone' },
    letter: 'T',
    stats: { files: 1, dirs: 1, bytes: 4096 },
    activity: [],
    transferHistory: [
      {
        id: 'tx-1',
        type: 'concluído',
        direction: 'upload',
        name: 'contrato.pdf',
        path: '/Contratos/contrato.pdf',
        total: 4096,
        ts: Date.now(),
      },
    ],
  });

  const activityList = byId.get('activityList');
  assert.ok(activityList, 'Container #activityList deve existir');

  const buttons = collectButtons(activityList);
  assert.equal(buttons.length, 2, `Esperava 2 botões no item concluído (abrir arquivo + abrir pasta), encontrou ${buttons.length}`);

  const openFileBtn = buttons.find((b) => /arquivo/i.test(`${b.title} ${b.getAttribute('aria-label') || ''}`));
  const openFolderBtn = buttons.find((b) => /pasta/i.test(`${b.title} ${b.getAttribute('aria-label') || ''}`));

  assert.ok(openFileBtn, 'Botão de abrir arquivo deve existir no item concluído');
  assert.ok(openFolderBtn, 'Botão de abrir pasta deve existir no item concluído');

  openFileBtn.click();
  openFolderBtn.click();

  assert.equal(apiCalls.openDriveFile.length, 1, 'api.openDriveFile deve ser chamado ao clicar no botão de abrir arquivo');
  assert.equal(apiCalls.openDriveFolder.length, 1, 'api.openDriveFolder deve ser chamado ao clicar no botão de abrir pasta');
  assert.equal(apiCalls.openDriveFile[0], '/Contratos/contrato.pdf');
  assert.equal(apiCalls.openDriveFolder[0], '/Contratos/contrato.pdf');
});

test('DriveTargetOpener resolve caminhos no modo cfapi usando mountPath sem exigir letra', async () => {
  const openerPath = path.join(ROOT, 'src/main/drive-target-opener.js');
  const shellCalls = { openPath: [], showItemInFolder: [] };
  const mockElectron = {
    shell: {
      openPath(target) {
        shellCalls.openPath.push(target);
        return Promise.resolve('');
      },
      showItemInFolder(target) {
        shellCalls.showItemInFolder.push(target);
      },
    },
  };

  const origLoad = Module._load;
  delete require.cache[openerPath];
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  let DriveTargetOpener;
  try {
    ({ DriveTargetOpener } = require(openerPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[openerPath];
  }

  const syncRoot = 'C:\\Users\\admin\\TeleVault';
  const opener = new DriveTargetOpener({
    state: () => ({
      mounted: { letter: '', mode: 'cfapi', mountPath: syncRoot },
    }),
  });

  const openRoot = await opener.openMountPoint();
  assert.equal(openRoot.ok, true);
  assert.equal(shellCalls.openPath[0], syncRoot);

  const openFile = await opener.openDriveFile('/Contratos/2026/contrato.pdf');
  assert.equal(openFile.ok, true);
  assert.equal(shellCalls.openPath[1], path.win32.join(syncRoot, '/Contratos/2026/contrato.pdf'));

  const openFolder = await opener.openDriveFolder('/Contratos/2026/contrato.pdf');
  assert.equal(openFolder.ok, true);
  assert.equal(shellCalls.showItemInFolder[0], path.win32.join(syncRoot, '/Contratos/2026/contrato.pdf'));

  const traversal = await opener.openDriveFile('../segredo.txt');
  assert.equal(traversal.ok, false);
});

test('DriveTargetOpener resolve caminhos quando mountPath esta presente sem letter mesmo fora de mode=cfapi', async () => {
  const openerPath = path.join(ROOT, 'src/main/drive-target-opener.js');
  const shellCalls = { openPath: [] };
  const mockElectron = {
    shell: {
      openPath(target) {
        shellCalls.openPath.push(target);
        return Promise.resolve('');
      },
      showItemInFolder() {},
    },
  };

  const origLoad = Module._load;
  delete require.cache[openerPath];
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  let DriveTargetOpener;
  try {
    ({ DriveTargetOpener } = require(openerPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[openerPath];
  }

  const syncRoot = 'D:\\Nuvem\\TeleVault';
  const opener = new DriveTargetOpener({
    state: () => ({
      mounted: { letter: '', mode: 'native', mountPath: syncRoot },
    }),
  });

  const res = await opener.openDriveFile('Notas/lista.txt');
  assert.equal(res.ok, true);
  assert.equal(shellCalls.openPath[0], path.win32.join(syncRoot, 'Notas/lista.txt'));
});

test('DriveTargetOpener abre pastas e revela arquivos sem abrir o conteudo', async () => {
  const openerPath = path.join(ROOT, 'src/main/drive-target-opener.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-open-explorer-'));
  const folder = path.join(root, 'Pasta');
  fs.mkdirSync(folder);
  const file = path.join(root, 'arquivo.txt');
  fs.writeFileSync(file, 'conteudo');
  const calls = { openPath: [], showItemInFolder: [] };
  const mockElectron = {
    shell: {
      async openPath(target) { calls.openPath.push(target); return ''; },
      showItemInFolder(target) { calls.showItemInFolder.push(target); },
    },
  };
  const origLoad = Module._load;
  delete require.cache[openerPath];
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  let DriveTargetOpener;
  try {
    ({ DriveTargetOpener } = require(openerPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[openerPath];
  }

  try {
    const opener = new DriveTargetOpener({
      state: () => ({ mounted: { letter: '', mode: 'cfapi', mountPath: root } }),
      log() {},
    });
    const openedFolder = await opener.openDriveItemInExplorer('Pasta');
    assert.deepEqual(openedFolder, { ok: true });
    assert.equal(calls.openPath[0], path.win32.join(root, 'Pasta'));
    const revealedFile = await opener.openDriveItemInExplorer('arquivo.txt');
    assert.deepEqual(revealedFile, { ok: true });
    assert.equal(calls.showItemInFolder[0], path.win32.join(root, 'arquivo.txt'));
    assert.deepEqual(await opener.openDriveItemInExplorer('../fora.txt'), { ok: false, error: 'Caminho inválido.' });
    assert.deepEqual(await opener.openDriveItemInExplorer('ausente.txt'), { ok: false, error: 'Item indisponível no Explorador.' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
