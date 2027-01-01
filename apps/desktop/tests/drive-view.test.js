'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const DOM_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'dom.js'), 'utf8');
const STORE_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'state-store.js'), 'utf8');
const DRIVE_JS = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'drive-view.js'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(ROOT, 'renderer', 'style.css'), 'utf8');

function makeClassList(initial = '') {
  const set = new Set(String(initial).split(/\s+/).filter(Boolean));
  return {
    add(...tokens) {
      for (const token of tokens) if (token) set.add(token);
    },
    remove(...tokens) {
      for (const token of tokens) set.delete(token);
    },
    toggle(token, force) {
      const next = force === undefined ? !set.has(token) : Boolean(force);
      if (next) set.add(token);
      else set.delete(token);
      return next;
    },
    contains(token) {
      return set.has(token);
    },
  };
}

function makeEl(id, tagName = 'div', initialClass = '') {
  const attrs = new Map();
  const listeners = new Map();
  return {
    id,
    tagName,
    children: [],
    dataset: {},
    style: {},
    value: '',
    disabled: false,
    textContent: '',
    classList: makeClassList(initialClass),
    setAttribute(name, value) {
      attrs.set(String(name), String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...children) {
      for (const child of children) this.appendChild(child);
    },
    replaceChildren(...nodes) {
      this.children = [];
      for (const node of nodes) {
        if (node && node._isFragment) this.children.push(...node.children);
        else if (node) this.children.push(node);
      }
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const listener of listeners.get('click') || []) listener();
      if (typeof this.onclick === 'function') this.onclick();
    },
    closest() {
      return null;
    },
  };
}

function createDriveHarness({ mountResponse = { ok: true, data: true }, verifyResult = { ok: true } } = {}) {
  const ids = new Map([
    ['driveHero', makeEl('driveHero', 'div', 'drive-card')],
    ['driveTitle', makeEl('driveTitle', 'h1')],
    ['driveStatusDot', makeEl('driveStatusDot', 'span', 'dot-green-sm hidden')],
    ['driveStatusTxt', makeEl('driveStatusTxt', 'span')],
    ['driveSub', makeEl('driveSub', 'p')],
    ['driveUsageVal', makeEl('driveUsageVal', 'span')],
    ['btnMount', makeEl('btnMount', 'button', 'prim')],
    ['btnOpenDrive', makeEl('btnOpenDrive', 'button', 'prim hidden')],
    ['btnUnmount', makeEl('btnUnmount', 'button', 'sec-danger hidden')],
    ['btnInstallWinfsp', makeEl('btnInstallWinfsp', 'button', 'prim')],
    ['btnGoTransfers', makeEl('btnGoTransfers', 'button', 'sec')],
    ['btnVerifyIntegrity', makeEl('btnVerifyIntegrity', 'button', 'sec')],
    ['pillReadyIo', makeEl('pillReadyIo', 'span')],
    ['driveLetterSelect', makeEl('driveLetterSelect', 'select')],
    ['winfspNotice', makeEl('winfspNotice', 'div', 'notice-banner hidden')],
    ['mountOverlay', makeEl('mountOverlay', 'div', 'mount-overlay hidden')],
    ['mountOverlayTitle', makeEl('mountOverlayTitle', 'div')],
    ['subLblCache', makeEl('subLblCache', 'span')],
    ['subLblDc', makeEl('subLblDc', 'span')],
    ['nFiles', makeEl('nFiles', 'b')],
    ['kpiRootFolders', makeEl('kpiRootFolders', 'span')],
    ['nFolders', makeEl('nFolders', 'b')],
    ['kpiMaxDepth', makeEl('kpiMaxDepth', 'span')],
    ['nUsageNum', makeEl('nUsageNum', 'span')],
    ['nUsageUnit', makeEl('nUsageUnit', 'span')],
    ['nMountMode', makeEl('nMountMode', 'b')],
    ['pillDriverDot', makeEl('pillDriverDot', 'span')],
    ['pillDriverTxt', makeEl('pillDriverTxt', 'span')],
    ['kpiChannelSummary', makeEl('kpiChannelSummary', 'span')],
    ['channelName', makeEl('channelName', 'span')],
    ['optChannelUsage', makeEl('optChannelUsage', 'span')],
    ['optPartitionLabel', makeEl('optPartitionLabel', 'span')],
    ['driveBar', makeEl('driveBar', 'i')],
    ['integrityResult', makeEl('integrityResult', 'p', 'info-inline hidden')],
    ['integrity-details-dialog', Object.assign(makeEl('integrity-details-dialog', 'dialog'), { opened: false, showModal() { this.opened = true; }, close() { this.opened = false; } })],
    ['integrity-details-list', makeEl('integrity-details-list', 'ul')],
    ['btnCloseIntegrityDetails', makeEl('btnCloseIntegrityDetails', 'button')],
    ['btnCloseIntegrityDetailsFooter', makeEl('btnCloseIntegrityDetailsFooter', 'button')],
  ]);

  const doc = {
    getElementById(id) {
      return ids.get(id) || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      return makeEl('', tag);
    },
    createDocumentFragment() {
      return {
        _isFragment: true,
        children: [],
        appendChild(node) {
          this.children.push(node);
          return node;
        },
      };
    },
  };

  const ipcCalls = [];
  const toasts = [];
  const rawApi = {
    abrirUnidade() {
      ipcCalls.push({ method: 'abrirUnidade' });
    },
    letras: async () => ({ ok: true, data: ['T', 'U'] }),
    montar: async (letter) => {
      ipcCalls.push({ method: 'montar', args: [letter] });
      return typeof mountResponse === 'function' ? mountResponse(letter) : mountResponse;
    },
    desmontar: async () => {
      ipcCalls.push({ method: 'desmontar' });
      return { ok: true, data: true };
    },
    instalarWinfsp: async () => ({ ok: true, data: true }),
    verificarIntegridade: async () => ({ ok: true, data: verifyResult }),
  };

  const win = { TeleVaultUI: null };
  const ctx = vm.createContext({
    document: doc,
    window: win,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
  });

  vm.runInContext(DOM_JS, ctx, { filename: 'renderer/modules/dom.js' });
  vm.runInContext(STORE_JS, ctx, { filename: 'renderer/modules/state-store.js' });
  vm.runInContext(DRIVE_JS, ctx, { filename: 'renderer/modules/drive-view.js' });

  const { DomHelper, IpcClient, StateStore, DriveView } = ctx.window.TeleVaultUI;
  const dom = new DomHelper();
  const toast = {
    show(message, isError = false) {
      toasts.push({ message, isError });
    },
  };
  const ipc = new IpcClient(rawApi, dom, toast);
  const store = new StateStore(dom);
  const view = new DriveView({ dom, ipc, toast, store });
  view.bind();

  return { view, store, ids, ipcCalls, toasts, dom };
}

function baseState(overrides = {}) {
  return {
    brand: {
      appName: 'TeleVault',
      tagline: 'Cofre criptografado',
      channelTitle: 'TeleVault Storage',
      volumeLabel: 'TeleVault',
    },
    vault: {
      status: 'desbloqueado',
      remembered: false,
      canRemember: true,
      remoteLocked: false,
    },
    status: 'montado',
    mounted: null,
    mounting: false,
    letter: 'T',
    freeLetters: ['T', 'U'],
    winfsp: true,
    stats: { bytes: 2048, files: 3, dirs: 1 },
    telemetry: {
      cacheUsedBytes: 512,
      cacheMaxBytes: 2048,
      dcLabel: 'DC2 Amsterdam',
      maxFolderDepth: 2,
      pingMs: 18,
    },
    activity: [],
    transferHistory: [],
    ...overrides,
  };
}

test('DriveView em modo cfapi renderiza status nativo, subtitulo Cloud Files/Explorer, label PASTA e desabilita seletor de letra', () => {
  const { view, store, ids } = createDriveHarness();
  const syncPath = 'C:\\Users\\Baggute\\TeleVault';
  const state = baseState({
    mountMode: 'cfapi',
    syncRootPath: syncPath,
    winfsp: false,
    mounted: { letter: '', mode: 'cfapi', mountPath: syncPath },
  });

  store.setState(state);
  view.render(state);

  assert.equal(ids.get('driveStatusTxt').textContent, 'Sincronizado (Nativo)');
  assert.doesNotMatch(ids.get('driveStatusTxt').textContent, /Montado em\s*:\\/i);
  assert.match(ids.get('driveSub').textContent, /Cloud Files/i);
  assert.match(ids.get('driveSub').textContent, /Explorer|Explorador/i);
  assert.equal(ids.get('optPartitionLabel').textContent, 'TeleVault Drive');
  assert.equal(ids.get('optPartitionLabel').textContent.includes(syncPath), false);
  assert.doesNotMatch(ids.get('optPartitionLabel').textContent, /PARTIÇÃO|WINFSP/i);
  assert.equal(ids.get('nMountMode').textContent, 'Nativo');
  assert.equal(ids.get('driveLetterSelect').disabled, true);
  assert.equal(ids.get('btnOpenDrive').classList.contains('hidden'), false);
  assert.equal(ids.get('btnUnmount').classList.contains('hidden'), false);
  assert.equal(ids.get('btnMount').classList.contains('hidden'), true);
  assert.equal(ids.get('winfspNotice').classList.contains('hidden'), true);
  assert.equal(ids.get('driveHero').classList.contains('mounted'), true);
  assert.equal(ids.get('driveStatusDot').classList.contains('hidden'), false);
});

test('DriveView em modo cfapi desmontado ou conectando nao exibe letra de unidade nem PARTICAO WINFSP', () => {
  const { view, store, ids } = createDriveHarness();
  const syncPath = 'C:\\Users\\Baggute\\TeleVault';
  const state = baseState({
    status: 'conectado',
    mountMode: 'cfapi',
    syncRootPath: syncPath,
    winfsp: false,
    mounted: null,
    mounting: true,
  });

  store.setState(state);
  view.render(state);

  assert.doesNotMatch(ids.get('driveStatusTxt').textContent, /Montando\s+[A-Z]:/i);
  assert.doesNotMatch(ids.get('mountOverlayTitle').textContent, /unidade\s+[A-Z]:/i);
  assert.equal(ids.get('optPartitionLabel').textContent, 'TeleVault Drive');
  assert.equal(ids.get('optPartitionLabel').textContent.includes(syncPath), false);
  assert.equal(ids.get('nMountMode').textContent, 'Nativo');
  assert.equal(ids.get('driveLetterSelect').disabled, true);
  assert.equal(ids.get('winfspNotice').classList.contains('hidden'), true);
});

test('DriveView em modo rclone mantem rotulo de letra e particao WinFsp', () => {
  const { view, store, ids } = createDriveHarness();
  const mountedState = baseState({
    mountMode: 'rclone',
    mounted: { letter: 'T', mode: 'rclone' },
  });

  store.setState(mountedState);
  view.render(mountedState);

  assert.equal(ids.get('driveStatusTxt').textContent, 'Montado em T:\\');
  assert.match(ids.get('driveSub').textContent, /WinFsp/i);
  assert.equal(ids.get('optPartitionLabel').textContent, 'PARTIÇÃO T:\\WINFSP');
  assert.equal(ids.get('nMountMode').textContent, 'WinFsp');
  assert.equal(ids.get('driveLetterSelect').disabled, true);
  assert.equal(ids.get('btnOpenDrive').classList.contains('hidden'), false);
  assert.equal(ids.get('btnUnmount').classList.contains('hidden'), false);

  const unmountedState = baseState({
    status: 'conectado',
    mountMode: 'rclone',
    mounted: null,
    mounting: false,
  });
  store.setState(unmountedState);
  view.render(unmountedState);

  assert.equal(ids.get('driveStatusTxt').textContent, 'Desmontado');
  assert.equal(ids.get('driveLetterSelect').disabled, false);
  assert.equal(ids.get('btnMount').classList.contains('hidden'), false);
  assert.equal(ids.get('btnMount').disabled, false);
  assert.equal(ids.get('btnOpenDrive').classList.contains('hidden'), true);
  assert.equal(ids.get('btnUnmount').classList.contains('hidden'), true);
});

test('DriveView _mount usa resposta IPC montar para toast em modo cfapi mesmo com store anterior em rclone', async () => {
  const syncPath = 'C:\\Users\\Baggute\\TeleVault';
  const { view, store, ids, ipcCalls, toasts } = createDriveHarness({
    mountResponse: {
      ok: true,
      data: {
        mounted: { letter: '', mode: 'cfapi', mountPath: syncPath },
        mountMode: 'cfapi',
        syncRootPath: syncPath,
      },
    },
  });
  const staleState = baseState({
    status: 'conectado',
    mountMode: 'rclone',
    letter: 'T',
    mounted: null,
  });

  store.setState(staleState);
  view.render(staleState);

  await ids.get('btnMount').onclick();

  assert.equal(ipcCalls.some((c) => c.method === 'montar'), true);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, 'TeleVault conectado ao Windows Explorer.');
  assert.doesNotMatch(toasts[0].message, /Unidade montada em/i);
});

test('DriveView _mount usa resposta IPC montar para toast em modo rclone com letra retornada', async () => {
  const { view, store, ids, ipcCalls, toasts } = createDriveHarness({
    mountResponse: {
      ok: true,
      data: {
        mounted: { letter: 'U', mode: 'rclone', mountPath: 'U:\\' },
        mountMode: 'rclone',
      },
    },
  });
  const staleState = baseState({
    status: 'conectado',
    mountMode: 'cfapi',
    letter: 'T',
    mounted: null,
  });

  store.setState(staleState);
  view.render(staleState);

  await ids.get('btnMount').onclick();

  assert.equal(ipcCalls.some((c) => c.method === 'montar'), true);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].message, 'Unidade montada em U:');
});

test('popup de integridade possui tema, cartões de divergência e rolagem responsiva', () => {
  assert.match(STYLE_CSS, /#integrity-details-dialog\s*\{/);
  assert.match(STYLE_CSS, /#integrity-details-dialog::backdrop/);
  assert.match(STYLE_CSS, /#integrity-details-dialog \.integrity-details-body\s*\{[\s\S]*?overflow-y:\s*auto/);
  assert.match(STYLE_CSS, /#integrity-details-dialog \.integrity-details-list\s*\{[\s\S]*?max-height:/);
  assert.match(STYLE_CSS, /#integrity-details-dialog \.integrity-detail-item\s*\{/);
  assert.match(STYLE_CSS, /@media\s*\(max-width:\s*520px\)/);
});

test('DriveView mostra os motivos e caminhos das divergências no popup de integridade', async () => {
  const { ids, toasts, dom } = createDriveHarness({
    verifyResult: {
      ok: false,
      checkedAt: 1735689600000,
      remoteChecked: true,
      errors: [
        { path: '/Fotos/ferias.jpg', msgId: 812, reason: 'Mensagem 812 ausente no Telegram.' },
        { path: '/Docs/relatorio.pdf', reason: 'Metadados criptográficos (fileId/wrappedKey) ausentes.' },
      ],
    },
  });

  assert.ok(dom.byId('integrity-details-dialog'));
  assert.ok(dom.byId('integrity-details-list'));
  await ids.get('btnVerifyIntegrity').onclick();

  const dialog = ids.get('integrity-details-dialog');
  const details = ids.get('integrity-details-list').children;
  assert.equal(dialog.opened, true);
  assert.equal(details.length, 2);
  assert.equal(details[0].children[0].textContent, '/Fotos/ferias.jpg');
  assert.match(details[0].children[1].textContent, /Mensagem 812 ausente no Telegram/);
  assert.equal(details[1].children[0].textContent, '/Docs/relatorio.pdf');
  assert.match(details[1].children[1].textContent, /Metadados criptográficos/);
  assert.equal(toasts.at(-1).message, 'Divergência encontrada na verificação!');

  ids.get('btnCloseIntegrityDetails').click();
  assert.equal(dialog.opened, false);
});
