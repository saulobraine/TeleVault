'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CfApiManager } = require('../src/cfapi');
const { IndexStore } = require('../src/index-store');

function createManagerWithFakeSidecar(t, extraConfig = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cfapi-p2-'));
  const indexStore = new IndexStore(path.join(tempDir, 'index.json'));
  t.after(() => {
    clearTimeout(indexStore._saveTimer);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const writtenLines = [];
  const stdin = new PassThrough();
  stdin.on('data', (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim()) writtenLines.push(JSON.parse(line));
    }
  });

  const manager = new CfApiManager({
    syncRootPath: 'C:\\SyncRoot',
    driveServer: { port: 48721, token: 'test-token' },
    telegramStorage: {},
    indexStore,
    log() {},
    ...extraConfig,
  });
  manager.sidecar = { stdin, kill() {} };

  return { manager, indexStore, writtenLines };
}

test('cancelPendingCommands rejeita e limpa timeout de requests sidecar pendentes no shutdown', async (t) => {
  const { manager } = createManagerWithFakeSidecar(t);
  const pending = manager.sendCommand({ action: 'getPlaceholderInfo', path: 'Docs' });
  assert.equal(manager.pendingRequests.size, 1);
  manager.cancelPendingCommands('shutdown test');
  await assert.rejects(pending, /shutdown test/);
  assert.equal(manager.pendingRequests.size, 0);
});

test('createPlaceholdersFromIndex cobre a arvore inteira, nao apenas o nivel 1', async (t) => {
  const { manager, indexStore } = createManagerWithFakeSidecar(t);
  indexStore.mkdirp('/docs/2026/contratos');
  indexStore.putFile('/docs/2026/contratos/acordo.pdf', {
    size: 4096,
    mtime: 1700000000000,
    parts: [{ msgId: 11, size: 4096, encSize: 4124 }],
  });
  indexStore.putFile('/readme.txt', {
    size: 512,
    mtime: 1700000001000,
    parts: [{ msgId: 12, size: 512, encSize: 540 }],
  });

  const commands = [];
  manager.sendCommand = async (cmd) => {
    commands.push(cmd);
    return {};
  };

  await manager.createPlaceholdersFromIndex();

  const byPath = new Map(commands.map((c) => [c.path, c]));
  // The old contract stopped at level 1, which is exactly why /ConservasBraine
  // showed 2 of 32 entries: Windows never populates a folder it has no
  // placeholder for. Every ancestor must exist before the file is created.
  assert.equal(byPath.get('docs').isDir, true);
  assert.equal(byPath.get('docs/2026').isDir, true);
  assert.equal(byPath.get('docs/2026/contratos').isDir, true);
  assert.equal(byPath.get('readme.txt').isDir, false);
  assert.equal(byPath.get('readme.txt').size, 512);

  const fileEntry = byPath.get('docs/2026/contratos/acordo.pdf');
  assert.ok(fileEntry, 'the deepest file gets its own placeholder');
  assert.equal(fileEntry.size, 4096);

  // Parents must be created before their children.
  const order = commands.map((c) => c.path);
  assert.ok(order.indexOf('docs') < order.indexOf('docs/2026'));
  assert.ok(order.indexOf('docs/2026') < order.indexOf('docs/2026/contratos'));
  assert.ok(order.indexOf('docs/2026/contratos') < order.indexOf('docs/2026/contratos/acordo.pdf'));
});

test('RPC reverso fetchPlaceholders lista filhos do indexStore e filtra wildcard case-insensitive', async (t) => {
  const { manager, indexStore, writtenLines } = createManagerWithFakeSidecar(t);
  indexStore.mkdirp('/Docs/Subpasta');
  indexStore.putFile('/Docs/Relatorio_2026.PDF', {
    size: 2048,
    mtime: 1700000005000,
    parts: [{ msgId: 21, size: 2048, encSize: 2076 }],
  });
  indexStore.putFile('/Docs/nota.txt', {
    size: 128,
    mtime: 1700000006000,
    parts: [{ msgId: 22, size: 128, encSize: 156 }],
  });

  manager.handleSidecarMessage(Buffer.from(JSON.stringify({
    rpc: 'fetchPlaceholders',
    reqId: 91,
    dir: 'Docs',
    pattern: '',
  }) + '\n'));

  manager.handleSidecarMessage(Buffer.from(JSON.stringify({
    rpc: 'fetchPlaceholders',
    reqId: 92,
    dir: '/Docs',
    pattern: '*.pdf',
  }) + '\n'));

  manager.handleSidecarMessage(Buffer.from(JSON.stringify({
    rpc: 'fetchPlaceholders',
    reqId: 93,
    dir: '/Docs',
    pattern: 'sub*',
  }) + '\n'));

  // O reply do fetchPlaceholders é assíncrono (debounce de callbacks
  // idênticos): aguarda os ticks antes de conferir as 3 respostas.
  for (let i = 0; i < 50 && writtenLines.length < 3; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(writtenLines.length, 3);
  assert.equal(writtenLines[0].rpcReply, 91);
  assert.equal(writtenLines[0].ok, true);
  assert.equal(writtenLines[0].entries.length, 3);

  const pdf = writtenLines[0].entries.find((e) => e.name === 'Relatorio_2026.PDF');
  const storedPdf = indexStore.get('/Docs/Relatorio_2026.PDF');
  assert.deepEqual(pdf, {
    name: 'Relatorio_2026.PDF',
    isDir: false,
    size: 2048,
    mtimeMs: 1700000005000,
    creationTimeMs: storedPdf.ctime,
  });

  const sub = writtenLines[0].entries.find((e) => e.name === 'Subpasta');
  assert.equal(sub.isDir, true);
  assert.equal(sub.size, 0);
  assert.equal(typeof sub.mtimeMs, 'number');
  assert.equal(typeof sub.creationTimeMs, 'number');

  assert.equal(writtenLines[1].rpcReply, 92);
  assert.deepEqual(writtenLines[1].entries.map((e) => e.name), ['Relatorio_2026.PDF']);

  assert.equal(writtenLines[2].rpcReply, 93);
  assert.deepEqual(writtenLines[2].entries.map((e) => e.name), ['Subpasta']);
});

test('CfApiManager despacha eventos assincronos do sidecar para callbacks tipados', (t) => {
  const received = {
    all: [],
    fileClosed: [],
    dehydrateCompleted: [],
    deleteCompleted: [],
    renameCompleted: [],
    hydrationProgress: [],
    hydrationError: [],
  };

  const { manager } = createManagerWithFakeSidecar(t, {
    onEvent: (evt) => received.all.push(evt),
    onFileClosed: (evt) => received.fileClosed.push(evt),
    onDehydrateCompleted: (evt) => received.dehydrateCompleted.push(evt),
    onDeleteCompleted: (evt) => received.deleteCompleted.push(evt),
    onRenameCompleted: (evt) => received.renameCompleted.push(evt),
    onHydrationProgress: (evt) => received.hydrationProgress.push(evt),
    onHydrationError: (evt) => received.hydrationError.push(evt),
  });

  const payloads = [
    { event: 'fileClosed', path: 'docs/a.txt', modified: true },
    { event: 'dehydrateCompleted', path: 'docs/a.txt' },
    { event: 'deleteCompleted', path: 'docs/old.txt', isDir: false },
    { event: 'renameCompleted', fromPath: 'docs/b.txt', path: 'docs/c.txt', isDir: false },
    { event: 'hydrationProgress', path: 'video.mp4', bytesDone: 512, bytesTotal: 2048 },
    { event: 'hydrationError', path: 'video.mp4', error: 'sem rede', code: 'NETWORK' },
  ];

  // Also test chunked NDJSON line splitting across buffers
  const raw = payloads.map((p) => JSON.stringify(p)).join('\n') + '\n';
  const mid = Math.floor(raw.length / 2);
  manager.handleSidecarMessage(Buffer.from(raw.slice(0, mid)));
  manager.handleSidecarMessage(Buffer.from(raw.slice(mid)));

  assert.equal(received.all.length, 6);
  assert.deepEqual(received.fileClosed, [{ event: 'fileClosed', path: 'docs/a.txt', modified: true, deleted: false }]);
  assert.deepEqual(received.dehydrateCompleted, [{ event: 'dehydrateCompleted', path: 'docs/a.txt' }]);
  assert.deepEqual(received.deleteCompleted, [{ event: 'deleteCompleted', path: 'docs/old.txt', isDir: false }]);
  assert.deepEqual(received.renameCompleted, [{ event: 'renameCompleted', fromPath: 'docs/b.txt', path: 'docs/c.txt', isDir: false }]);
  assert.deepEqual(received.hydrationProgress, [{ event: 'hydrationProgress', path: 'video.mp4', bytesDone: 512, bytesTotal: 2048 }]);
  assert.deepEqual(received.hydrationError, [{ event: 'hydrationError', path: 'video.mp4', error: 'sem rede', code: 'NETWORK' }]);
});
