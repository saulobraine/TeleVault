'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');
const { handleRcloneOutput } = require('../src/mount/rclone-process');

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

test('handleRcloneOutput ignora erro benigno de symlink na raiz e preserva lastErr/erros reais', () => {
  const logs = [];
  let woke = false;
  const host = { log: (...args) => logs.push(args.join(' ')) };
  const state = { lastErr: 'anterior', wakePoll: () => { woke = true; } };

  handleRcloneOutput(host, Buffer.from('2026/12/02 22:19:18 ERROR : symlinks not supported without the --links flag: /\r\n'), state);
  assert.equal(logs.length, 0);
  assert.equal(state.lastErr, 'anterior');

  handleRcloneOutput(host, Buffer.from('The service rclone has been started.\r\n'), state);
  assert.equal(woke, true);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /The service rclone has been started/);
});

test('OptionsView._applyProfile preserva msgCacheTtlMs = 30 min e _stepTuning respeita partes MTProto ate 512 KiB', async () => {
  const optionsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'options-view.js'), 'utf8');
  const inputs = new Map();
  const makeInput = (id, value, min = '', max = '') => {
    const el = {
      id,
      value: String(value),
      min: String(min),
      max: String(max),
      checked: false,
      dataset: {},
      classList: { toggle() {} },
      setAttribute() {},
      addEventListener() {},
      style: {},
    };
    inputs.set(id, el);
    return el;
  };

  makeInput('optAutoMount', '');
  makeInput('optAutoStart', '');
  makeInput('optThumbnails', '');
  makeInput('optCache', '10', '1', '500');
  makeInput('optTransfers', '2', '1', '10');
  makeInput('optLanes', '2', '1', '8');
  makeInput('optPartSize', '512', '64', '512');
  makeInput('optMinInterval', '170', '0', '60000');
  makeInput('optStartInterval', '250', '0', '60000');
  makeInput('optMaxInterval', '1000', '0', '60000');
  makeInput('optFloodInterval', '250', '0', '60000');
  makeInput('optFloodMargin', '2500', '0', '60000');
  makeInput('optJitter', '100', '0', '60000');
  makeInput('optCooldown', '5000', '0', '600000');
  makeInput('optIncreaseFactor', '2', '1', '10');
  makeInput('optDecayFactor', '0.85', '0.5', '1');
  makeInput('optDecayEvery', '6', '1', '1000');
  makeInput('optReadParallelism', '4', '1', '16');
  makeInput('optMsgCacheTtl', '30', '1', '1440');
  makeInput('optPrewarmWorkers', '3', '0', '8');
  makeInput('optPrewarmMaxFiles', '300', '0', '5000');
  makeInput('optPrewarmMaxQueue', '600', '0', '20000');
  makeInput('optPrewarmBatch', '100', '1', '100');

  const sandbox = {
    TeleVaultUI: { Formatters: { bytes: (n) => `${n} B` } },
    setTimeout,
    clearTimeout,
  };
  const optionsTuningSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'options-tuning.js'), 'utf8');
  const optionsBotsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'options-bots.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(optionsTuningSrc, sandbox);
  vm.runInContext(optionsBotsSrc, sandbox);
  vm.runInContext(optionsSrc, sandbox);

  const savedPayloads = [];
  const dom = {
    byId: (id) => inputs.get(id) || null,
    queryAll: () => [],
    setText() {},
  };
  const ipc = {
    raw: { abrirDados() {} },
    async call(_btn, method, payload) {
      if (method === 'salvarOpcoes') {
        savedPayloads.push(payload);
        return { tuning: payload.tuning };
      }
      return null;
    },
  };
  const toast = { show() {} };
  const view = new sandbox.TeleVaultUI.OptionsView({ dom, ipc, toast });

  view._applyProfile('agressivo');
  assert.equal(inputs.get('optMsgCacheTtl').value, '30');
  assert.equal(savedPayloads.at(-1).tuning.msgCacheTtlMs, 1800000);

  view._applyProfile('conservador');
  assert.equal(inputs.get('optMsgCacheTtl').value, '30');
  assert.equal(savedPayloads.at(-1).tuning.msgCacheTtlMs, 1800000);

  // Stepping optPartSize walks the supported MTProto sizes and stops at 512 KiB
  view._stepTuning({ dataset: { target: 'optPartSize', step: '-64' } });
  assert.equal(inputs.get('optPartSize').value, '256');
  view._stepTuning({ dataset: { target: 'optPartSize', step: '-64' } });
  assert.equal(inputs.get('optPartSize').value, '128');
  view._stepTuning({ dataset: { target: 'optPartSize', step: '64' } });
  assert.equal(inputs.get('optPartSize').value, '256');
  view._stepTuning({ dataset: { target: 'optPartSize', step: '64' } });
  assert.equal(inputs.get('optPartSize').value, '512');
  // 512 KiB é o teto MTProto; o stepping não pode sugerir partes maiores.
  view._stepTuning({ dataset: { target: 'optPartSize', step: '64' } });
  assert.equal(inputs.get('optPartSize').value, '512');
  view._stepTuning({ dataset: { target: 'optPartSize', step: '64' } });
  assert.equal(inputs.get('optPartSize').value, '512');
  view._stepTuning({ dataset: { target: 'optPartSize', step: '64' } });
  assert.equal(inputs.get('optPartSize').value, '512', 'não ultrapassa o limite de 512 KiB');
});

test('DriveServer pauseTransfer, resumeTransfer e cancelTransfer controlam upload ativo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ctrl-test-'));
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const masterKey = Buffer.alloc(32, 7);

  let uploadStepResolve = null;
  let startedUpload = false;
  let waitedAfterPause = false;
  let sawCancelled = false;
  let pauseWaitResolve = null;
  let pauseWaitEntered = new Promise((resolve) => { pauseWaitResolve = resolve; });

  const storage = {
    async uploadFile(_localPath, _name, _cap, _onProgress, _ref, isCancelled, waitIfPaused) {
      startedUpload = true;
      await new Promise((r) => { uploadStepResolve = r; });
      if (waitIfPaused) {
        waitedAfterPause = true;
        pauseWaitResolve();
        await waitIfPaused();
      }
      if (isCancelled && isCancelled()) {
        sawCancelled = true;
        throw Object.assign(new Error('Envio cancelado'), { code: 'ECONNABORTED' });
      }
      return { msgId: 101, size: 16 };
    },
    async deleteMessages() {},
  };

  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    maxUploads: 2,
  });
  const port = await server.start(0);
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1) Pause e resume completam o upload
  const put1 = new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/arquivo1.bin',
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': 5 },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(Buffer.from('hello'));
  });

  while (!startedUpload) await new Promise((r) => setTimeout(r, 10));
  const [activeId1] = [...server.active.keys()];
  assert.ok(activeId1, 'upload ativo deve ter tracker id');
  assert.equal(server.pauseTransfer(activeId1), true);
  assert.equal(server.active.get(activeId1).paused, true);
  assert.equal(server.active.get(activeId1).manualPaused, true);

  // Libera primeiro passo e espera o upload entrar efetivamente em waitIfPaused.
  uploadStepResolve();
  await pauseWaitEntered;
  assert.equal(waitedAfterPause, true);
  assert.equal(server.active.has(activeId1), true);

  assert.equal(server.resumeTransfer(activeId1), true);
  assert.equal(server.active.get(activeId1).paused, false);
  const status1 = await put1;
  assert.equal(status1, 201);
  assert.ok(index.get('/arquivo1.bin'));

  // 2) Cancelar upload pausado aborta imediatamente e não grava no índice
  startedUpload = false;
  waitedAfterPause = false;
  sawCancelled = false;
  pauseWaitEntered = new Promise((resolve) => { pauseWaitResolve = resolve; });
  const put2 = new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/arquivo2.bin',
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': 5 },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', (err) => resolve({ err }));
    req.end(Buffer.from('world'));
  });

  while (!startedUpload) await new Promise((r) => setTimeout(r, 10));
  const [activeId2] = [...server.active.keys()];
  assert.equal(server.pauseTransfer(activeId2), true);
  uploadStepResolve();
  await pauseWaitEntered;
  assert.equal(waitedAfterPause, true);

  assert.equal(server.cancelTransfer(activeId2), true);
  await put2;
  assert.equal(sawCancelled, true);
  assert.equal(index.get('/arquivo2.bin'), null);
  assert.ok(await waitFor(() => server.active.size === 0), 'upload cancelado deve sair do conjunto de ativos');
});

test('TransfersView conecta botões de pausar/retomar/cancelar e não inclui item cancelado no histórico concluído', async () => {
  const domSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'dom.js'), 'utf8');
  const transfersSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-view.js'), 'utf8');

  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      type: '',
      value: '',
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      onclick: null,
      classList: { toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      replaceChildren(...nodes) {
        this.children = [];
        for (const n of nodes) {
          if (n && n.tagName === '#FRAGMENT') this.children.push(...n.children);
          else this.children.push(n);
        }
      },
      addEventListener() {},
    };
    return el;
  }

  const byIdMap = new Map([
    ['activityList', makeEl('div')],
    ['transfFilter', makeEl('input')],
    ['btnClearHistory', makeEl('button')],
    ['sidebarUploadCard', makeEl('div')],
    ['sidebarUploadSpeed', makeEl('span')],
  ]);

  const sandbox = {
    document: {
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      createDocumentFragment: () => makeEl('#fragment'),
      getElementById: (id) => byIdMap.get(id) || null,
      querySelectorAll: () => [],
    },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  };
  sandbox.window = sandbox;
  const transfersTrackerSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-tracker.js'), 'utf8');
  const transfersRenderersSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-renderers.js'), 'utf8');
  vm.createContext(sandbox);
  vm.runInContext(domSrc, sandbox);
  vm.runInContext(transfersTrackerSrc, sandbox);
  vm.runInContext(transfersRenderersSrc, sandbox);
  vm.runInContext(transfersSrc, sandbox);

  const ipcCalls = [];
  const toasts = [];
  const stateObj = {
    mounted: { letter: 'T' },
    telemetry: { pendingSyncCount: 0 },
    activity: [{ id: 'abc1', type: 'enviando', name: 'video.mp4', path: '/video.mp4', done: 50, total: 100, speedBps: 10 }],
    transferHistory: [],
  };
  const view = new sandbox.TeleVaultUI.TransfersView({
    dom: {
      byId: (id) => byIdMap.get(id) || null,
      queryAll: () => [],
      setText() {},
      toggleHidden() {},
    },
    ipc: {
      raw: { async estado() { return { ok: true, data: stateObj }; } },
      async call(_btn, method, arg) {
        ipcCalls.push([method, arg]);
        return {};
      },
    },
    toast: { show: (msg) => toasts.push(msg) },
    store: { state: stateObj, setState(next) { this.state = next; } },
  });

  view.onStateChange(stateObj);
  const findButtons = (node, out = []) => {
    if (!node) return out;
    if (node.tagName === 'BUTTON') out.push(node);
    for (const c of node.children || []) findButtons(c, out);
    return out;
  };

  let buttons = findButtons(byIdMap.get('activityList'));
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].title, 'Pausar transferência');
  assert.equal(buttons[1].title, 'Cancelar transferência');

  await buttons[0].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ipcCalls[0], ['pausarTransferencia', 'abc1']);
  assert.ok(toasts.includes('Transferência pausada.'), 'resposta IPC envelopada deve contar como sucesso');

  // Quando manualPaused=true, botão vira Retomar transferência
  stateObj.activity = [{ id: 'abc1', type: 'enviando', name: 'video.mp4', path: '/video.mp4', done: 50, total: 100, speedBps: 0, paused: true, manualPaused: true }];
  view._lastRenderMs = 0;
  view.onStateChange(stateObj);
  buttons = findButtons(byIdMap.get('activityList'));
  assert.equal(buttons[0].title, 'Retomar transferência');
  await buttons[0].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ipcCalls[1], ['retomarTransferencia', 'abc1']);

  // Cancelar não deve registrar o item como concluído ao sumir de state.activity
  await buttons[1].onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ipcCalls[2], ['cancelarTransferencia', 'abc1']);
  assert.ok(toasts.includes('Transferência cancelada.'), 'resposta IPC envelopada deve confirmar cancelamento');
  stateObj.activity = [];
  view._lastRenderMs = 0;
  view.onStateChange(stateObj);
  assert.equal(view._tracker.mergedHistory([]).length, 0);
});

test('IndexStore coalesce onChange de rajadas de changed() em uma notificação por tick, sem perder rev nem a escrita', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-coalesce-'));
  let store = null;
  try {
    store = new IndexStore(path.join(dir, 'index.json'));
    store.mkdirp('/pasta', true);
    let notifications = 0;
    store.setOnChange(() => { notifications += 1; });
    const revBefore = store.revision();

    for (let i = 0; i < 100; i++) {
      store.putFile(`/pasta/arquivo-${i}.txt`, { size: 1, parts: [{ msgId: i + 1, size: 1 }] });
    }
    assert.equal(notifications, 0, 'notificação não pode disparar no meio da rajada síncrona');
    assert.ok(store.revision() - revBefore >= 100, 'rev incrementa por mudança mesmo coalescendo a notificação');

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notifications, 1, 'rajada inteira coalesce em uma notificação');

    store.emitChange();
    assert.equal(notifications, 2, 'emitChange explícito segue síncrono');

    store.putFile('/pasta/depois.txt', { size: 1, parts: [{ msgId: 9999, size: 1 }] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notifications, 3, 'nova rajada após o tick notifica de novo');

    await store.saveNow();
    assert.ok(fs.existsSync(store.filePath()), 'saveNow continua escrevendo o índice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (store) clearTimeout(store._saveTimer);
  }
});

test('saveNow assíncrono coalescido: flush persiste o último estado da rajada e rev já gravada não reescreve', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-flush-'));
  let store = null;
  try {
    store = new IndexStore(path.join(dir, 'index.json'));
    store.mkdirp('/pasta', true);
    for (let i = 0; i < 30; i++) store.putFile(`/pasta/f${i}.txt`, { size: 1, parts: [{ msgId: i + 1, size: 1 }] });

    const first = store.saveNow();
    store.putFile('/pasta/ultimo.txt', { size: 1, parts: [{ msgId: 9999, size: 1 }] });
    const second = store.saveNow();
    await store.flushSave();
    await first;
    await second;

    const saved = JSON.parse(fs.readFileSync(store.filePath(), 'utf8'));
    assert.equal(saved.rev, store.revision());
    assert.ok(saved.nodes.some((n) => n.path === '/pasta/ultimo.txt'), 'flush persiste o estado mais recente da rajada');

    const mtime1 = fs.statSync(store.filePath()).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 15));
    await store.saveNow();
    await store.flushSave();
    assert.equal(fs.statSync(store.filePath()).mtimeMs, mtime1, 'saveNow na mesma rev não reescreve o arquivo');
  } finally {
    if (store) clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('falha de escrita do saveNow é nomeada no flushSave e o payload fica para a nova tentativa', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-savefail-'));
  const filePath = path.join(dir, 'index.json');
  let store = null;
  try {
    fs.mkdirSync(filePath);
    store = new IndexStore(filePath);
    store.mkdirp('/pasta', true);
    store.putFile('/pasta/x.txt', { size: 1, parts: [{ msgId: 7, size: 1 }] });

    store.saveNow();
    await assert.rejects(store.flushSave(), 'flushSave nomeia a falha de escrita em vez de resolvê-la em silêncio');

    fs.rmSync(filePath, { recursive: true, force: true });
    await store.saveNow();
    await store.flushSave();
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.ok(saved.nodes.some((n) => n.path === '/pasta/x.txt'), 'retry persiste o payload retido após a falha');
  } finally {
    if (store) clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('IndexStore.saveNow persiste mutacao in-place de node sem rev++/changed() (assinatura inclui nodes)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-norev-'));
  let store = null;
  try {
    store = new IndexStore(path.join(dir, 'index.json'));
    store.mkdirp('/pasta', true);
    store.putFile('/pasta/doc.bin', { size: 10, parts: [{ msgId: 111, size: 10 }] });
    await store.saveNow();
    await store.flushSave();
    const revAfterFirst = store.revision();
    const firstSaved = JSON.parse(fs.readFileSync(store.filePath(), 'utf8'));
    assert.equal(firstSaved.nodes.find((n) => n.path === '/pasta/doc.bin').parts[0].msgId, 111);

    const node = store.get('/pasta/doc.bin');
    node.parts[0].msgId = 222;
    node.size = 99;
    node.mtime = 123456789;
    assert.equal(store.revision(), revAfterFirst, 'mutacao in-place nao incrementa rev');

    await store.saveNow();
    await store.flushSave();
    const secondSaved = JSON.parse(fs.readFileSync(store.filePath(), 'utf8'));
    const savedNode = secondSaved.nodes.find((n) => n.path === '/pasta/doc.bin');
    assert.equal(savedNode.parts[0].msgId, 222, 'saveNow nao pode resolver sem escrever mutacao de parts sem rev++');
    assert.equal(savedNode.size, 99);
    assert.equal(savedNode.mtime, 123456789);
  } finally {
    if (store) clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: metaSnapshot/toJSON nao vazam nested mutavel (vault/sync/pastas)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-index-meta-deep-'));
  let store = null;
  try {
    store = new IndexStore(path.join(dir, 'index.json'));
    store.liveMeta().vault = { salt: 'aa', masterKey: 'segredo' };
    store.liveMeta().sync = { chats: { '1': { key: '1', on: true } }, ultimo: 1 };
    store.liveMeta().pastas = { '/docs': { chave: '/docs', ref: { id: 7 } } };

    const snap = store.metaSnapshot();
    snap.vault.salt = 'bb';
    snap.sync.chats['1'].on = false;
    snap.sync.ultimo = 999;
    snap.pastas['/docs'].ref.id = 8;
    assert.equal(store.liveMeta().vault.salt, 'aa', 'mutar snapshot.vault nao pode tocar o store');
    assert.equal(store.liveMeta().sync.chats['1'].on, true, 'mutar snapshot.sync.chats nao pode tocar o store');
    assert.equal(store.liveMeta().sync.ultimo, 1);
    assert.equal(store.liveMeta().pastas['/docs'].ref.id, 7);

    const doc = store.toJSON();
    doc.meta.vault.salt = 'cc';
    doc.meta.sync.chats['1'].on = false;
    assert.equal(store.liveMeta().vault.salt, 'aa', 'mutar toJSON().meta nao pode tocar o store');
    assert.equal(store.liveMeta().sync.chats['1'].on, true);
    assert.equal(doc.meta.vault.masterKey, undefined, 'serializeIndex segue redigindo masterKey');
  } finally {
    if (store) clearTimeout(store._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
