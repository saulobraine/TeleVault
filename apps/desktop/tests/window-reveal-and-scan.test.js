'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  revealWindow,
  attachWindowShowHandlers,
  runBoundedQuit,
} = require('../src/main/window-reveal');
const { scanDiskEntries, spawnDiskScanWorker, buildRemoteEntriesFromIndex, CfApiRuntime } = require('../src/main/cfapi-runtime');
const { walkDiskRawEntries } = require('../src/main/cfapi-disk-scan-worker');
const { resolveAppIconPath } = require('../src/main/application-bootstrap');

function createFakeWindow({ minimized = false, visible = false, destroyed = false } = {}) {
  const win = new EventEmitter();
  win.calls = [];
  win.webContents = new EventEmitter();
  win.isMinimized = () => minimized;
  win.isVisible = () => visible;
  win.isDestroyed = () => destroyed;
  win.restore = () => { minimized = false; win.calls.push('restore'); };
  win.show = () => { visible = true; win.calls.push('show'); };
  win.focus = () => { win.calls.push('focus'); };
  return win;
}

test('revealWindow mostra e foca janela oculta, restaura minimizada e recria quando null', () => {
  const hiddenWin = createFakeWindow({ visible: false });
  revealWindow(() => hiddenWin, () => { throw new Error('nao deve recriar'); });
  assert.deepEqual(hiddenWin.calls, ['show', 'focus']);

  const minWin = createFakeWindow({ minimized: true, visible: false });
  revealWindow(() => minWin, () => { throw new Error('nao deve recriar'); });
  assert.deepEqual(minWin.calls, ['restore', 'show', 'focus']);

  const createdWin = createFakeWindow({ visible: false });
  let current = null;
  revealWindow(
    () => current,
    () => { current = createdWin; return createdWin; },
  );
  assert.deepEqual(createdWin.calls, ['show', 'focus']);
});

test('attachWindowShowHandlers mostra e foca em ready-to-show e usa fallback em did-finish-load', async () => {
  const win1 = createFakeWindow({ visible: false });
  attachWindowShowHandlers(win1, 5000);
  win1.emit('ready-to-show');
  assert.deepEqual(win1.calls, ['show', 'focus']);

  const win2 = createFakeWindow({ visible: false });
  attachWindowShowHandlers(win2, 30);
  win2.webContents.emit('did-finish-load');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(win2.calls, ['show', 'focus']);
});

test('runBoundedQuit previne quit na 1a chamada, respeita timeout e libera 2a chamada', async () => {
  const state = { isQuitting: false, cleanupDone: false };
  let prevented = 0;
  let quitCalls = 0;
  const event = { preventDefault: () => { prevented += 1; } };

  await runBoundedQuit(
    event,
    state,
    () => new Promise(() => {}), // hangs forever
    () => { quitCalls += 1; },
    25,
  );

  assert.equal(prevented, 1);
  assert.equal(quitCalls, 1);
  assert.equal(state.cleanupDone, true);

  await runBoundedQuit(event, state, async () => {}, () => { quitCalls += 1; }, 25);
  assert.equal(prevented, 1, 'Segunda chamada apos cleanupDone nao deve bloquear quit');
});

test('walkDiskRawEntries pula entrada com statSync UNKNOWN sem abortar boot discovery', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-scan-stat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const badFile = path.join(dir, 'corrompido.bin');
  const goodFile = path.join(dir, 'saudavel.txt');
  fs.writeFileSync(badFile, 'bad');
  fs.writeFileSync(goodFile, 'ok');

  const entries = walkDiskRawEntries(dir, {
    readdirSync: (d, opts) => fs.readdirSync(d, opts),
    statSync: (targetPath) => {
      if (String(targetPath) === badFile) {
        throw Object.assign(new Error(`UNKNOWN: unknown error, stat '${badFile}'`), { code: 'UNKNOWN' });
      }
      return fs.statSync(targetPath);
    },
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, 'saudavel.txt');
});

test('scanDiskEntries roda em worker_threads sem chamar readdirSync/statSync na thread principal', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-scan-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'Sub'));
  fs.writeFileSync(path.join(dir, 'Sub', 'doc.txt'), 'abc');

  const origReaddirSync = fs.readdirSync;
  const origStatSync = fs.statSync;
  let mainThreadFsCalls = 0;
  fs.readdirSync = () => { mainThreadFsCalls += 1; throw new Error('nao deve rodar na main thread'); };
  fs.statSync = () => { mainThreadFsCalls += 1; throw new Error('nao deve rodar na main thread'); };
  t.after(() => {
    fs.readdirSync = origReaddirSync;
    fs.statSync = origStatSync;
  });

  const entries = await scanDiskEntries(
    dir,
    async () => ({ fileId: 'fid-w', pinState: 'unspecified', hydrated: true }),
    spawnDiskScanWorker,
  );

  assert.equal(mainThreadFsCalls, 0);
  assert.equal(entries.some((e) => e.path === 'Sub' && e.type === 'dir'), true);
  assert.equal(entries.some((e) => e.path === 'Sub/doc.txt' && e.type === 'file' && e.size === 3), true);
});

test('spawnDiskScanWorker termina worker ao abortar durante scan', async () => {
  const controller = new AbortController();
  const pending = spawnDiskScanWorker('C:\\unlikely-scan-root-for-abort-test', controller.signal);
  controller.abort();
  await assert.rejects(pending, /aborted/i);
});

test('scanDiskEntries enumera reparse directory Cloud Files somente se sidecar confirmar diretório já hidratado', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-scan-cloud-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'Docs'));
  fs.writeFileSync(path.join(dir, 'Docs', 'local.txt'), 'abc');
  const calls = [];
  const send = async (cmd) => {
    calls.push(cmd.path);
    // scanDiskEntries now gates on info.exists === true (a6f9128, cfapi-materialize.ts:79-81)
    // before enumerating a reparse directory or marking a file placeholder-known.
    if (cmd.path === 'Docs') return { exists: true, isDir: true, isPlaceholder: true, hydrated: true };
    return { exists: true, isDir: false, isPlaceholder: false, hydrated: true, fileId: 'local' };
  };
  const entries = await scanDiskEntries(dir, send, async () => [
    { path: 'Docs', type: 'dir', size: 0, mtimeMs: 0, cloudFilesReparsePoint: true },
  ]);
  assert.deepEqual(calls, ['Docs', 'Docs/local.txt']);
  assert.ok(entries.some((entry) => entry.path === 'Docs/local.txt' && entry.placeholderKnown && entry.isPlaceholder === false));

  const offline = await scanDiskEntries(dir, async () => ({ exists: true, isDir: true, isPlaceholder: true, hydrated: false }), async () => [
    { path: 'Docs', type: 'dir', size: 0, mtimeMs: 0, cloudFilesReparsePoint: true },
  ]);
  assert.deepEqual(offline, [], 'não enumerar/hidratar diretório offline');
});

test('resolveAppIconPath faz fallback para resourcesPath/assets quando app.asar/assets nao existe', () => {
  const baseDir = 'C:\\Program Files\\TeleVault\\resources\\app.asar\\src\\main';
  const resourcesPath = 'C:\\Program Files\\TeleVault\\resources';
  const expected = path.join(resourcesPath, 'assets', 'icon.ico');

  const resolved = resolveAppIconPath(baseDir, resourcesPath, 'win32', (p) => p === expected);
  assert.equal(resolved, expected);
});

test('attachWindowShowHandlers chama win.show() e focus() incondicionalmente e usa fallback padrao de 300ms', async () => {
  const win = createFakeWindow({ visible: true });
  attachWindowShowHandlers(win);
  win.webContents.emit('did-finish-load');
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.deepEqual(win.calls, ['show', 'focus']);
});

test('CfApiRuntime._forwardLifecycleEvent captura rejeicao sem gerar unhandledRejection', async () => {
  const logs = [];
  const runtime = new CfApiRuntime({ index: { allNodes: () => [] } }, {
    syncRootPath: 'C:\\Users\\Test\\TeleVault',
    log: (...args) => logs.push(args.join(' ')),
  });
  runtime._lifecycle = {
    async handleSidecarEvent() {
      throw new Error('CfSetInSyncState: O arquivo nao e um arquivo de nuvem.');
    },
  };

  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    await runtime._forwardLifecycleEvent({ event: 'fileClosed', path: 'Docs/a.txt' });
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  assert.equal(unhandled, 0);
  assert.ok(logs.some((line) => /CfSetInSyncState|lifecycle/i.test(line)));
  assert.equal(typeof buildRemoteEntriesFromIndex, 'function');
});
