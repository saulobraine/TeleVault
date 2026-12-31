'use strict';
// Regression for the re-upload loop (1785 PUTs for 595 paths, 0 new files):
// every boot the sidecar reports the same loose files, converts them to
// placeholders, the watcher reads the attribute change as a local create and
// the bridge PUTs the file again — which deletes the previous Telegram parts.
// Three guards, one test each: suppress on conversion, fingerprint gate in the
// bridge, and a persisted journal baseline after every PUT.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { CfApiManager } = require(path.join(ROOT, 'src/cfapi.js'));
const { CfApiSyncBridge } = require(path.join(ROOT, 'src/cfapi/sync-bridge.js'));
const { SyncStateTracker, toCfInSyncState } = require(path.join(ROOT, 'src/cfapi/sync-state.js'));
const { SuppressedPaths } = require(path.join(ROOT, 'src/cfapi/reconciler.js'));
const { SyncJournalStore } = require(path.join(ROOT, 'src/cfapi/sync-journal.js'));
const { runBootDiscovery } = require(path.join(ROOT, 'src/cfapi/discovery.js'));
const { scanDiskEntries } = require(path.join(ROOT, 'src/main/cfapi-materialize.js'));

const SYNC_ROOT = 'C:/Vault';
const FILE_PATH = `${SYNC_ROOT}/foto.jpg`;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function indexWith(entries) {
  const nodes = entries.map((entry) => ({
    path: entry.path,
    type: 'file',
    size: entry.size,
    mtime: entry.mtime,
    fileId: `file:${entry.path}`,
    parts: [{ msgId: 1, size: entry.size, encSize: entry.size }],
  }));
  return {
    list: (dirPath) => (dirPath === '/' ? nodes : []),
    allNodes: () => nodes,
    get: (target) => nodes.find((node) => node.path === target) || null,
  };
}

function makeBridge({ files, localIndex, uploadBaseline, log, now }) {
  const calls = [];
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: SYNC_ROOT,
    fs: {
      stat(target) {
        const file = files[target];
        if (!file) throw new Error(`ENOENT ${target}`);
        return { isDirectory: () => false, mtimeMs: file.mtimeMs, size: file.size };
      },
      exists: (target) => Boolean(files[target]),
      isOpenForWriting: () => false,
    },
    tracker,
    uploads: {
      async uploadFile(target) { calls.push(['upload', target]); return { fileId: 'file-1', encSize: 11, size: files[target].size }; },
      async deleteFile(target) { calls.push(['delete', target]); },
      async renameFile(from, to) { calls.push(['rename', from, to]); },
      async conflictCopy(local, remote) { calls.push(['conflictCopy', local, remote]); return { fileId: 'c', encSize: 1, size: 1 }; },
    },
    placeholders: { async setInSyncState(target, state) { calls.push(['state', target, state]); } },
    toCfInSyncState,
    log: log || (() => {}),
    now: now || (() => 5000),
    localIndex,
    uploadBaseline,
  });
  return { bridge, calls, tracker };
}

function uploadCount(calls) {
  return calls.filter((call) => call[0] === 'upload').length;
}

test('arquivo solto convertido em placeholder nao dispara create/upload', async () => {
  const syncRoot = makeTempDir('tv-convert-');
  try {
    fs.writeFileSync(path.join(syncRoot, 'foto.jpg'), 'bytes');
    const indexStore = indexWith([{ path: '/foto.jpg', size: 5, mtime: 1234 }]);
    const suppressedPaths = new SuppressedPaths(3000);
    const commands = [];
    const manager = new CfApiManager({
      syncRootPath: syncRoot,
      driveServer: { port: 0, token: '' },
      telegramStorage: {},
      indexStore,
      suppressedPaths,
      log: () => {},
    });
    manager.sendCommand = async (command) => {
      commands.push(command);
      if (command.action === 'getPlaceholderInfo') return { exists: true, isDir: false, isPlaceholder: false };
      return {};
    };

    await manager.createPlaceholdersFromIndex();

    assert.ok(
      commands.some((command) => command.action === 'convertFileToPlaceholder'),
      'o arquivo solto precisa ser convertido',
    );
    assert.equal(suppressedPaths.isSuppressed('foto.jpg'), true,
      'a conversao precisa silenciar o caminho no watcher (senao vira create -> PUT)');
    assert.equal(suppressedPaths.isSuppressed('/foto.jpg'), true, 'a supressao normaliza a barra inicial');
  } finally {
    fs.rmSync(syncRoot, { recursive: true, force: true });
  }
});

test('caminho ja indexado com size/mtime identicos nao sobe (gate de fingerprint)', async () => {
  const files = { [FILE_PATH]: { mtimeMs: 1234.9, size: 4096 } };
  const { bridge, calls } = makeBridge({
    files,
    localIndex: { fingerprintOf: (indexPath) => (indexPath === '/foto.jpg' ? { size: 4096, mtimeMs: 1234 } : null) },
  });

  const state = await bridge.handle({ kind: 'create', path: FILE_PATH, at: 5000 });

  assert.equal(state, 'in-sync', 'arquivo identico ao indice ja esta em sincronia');
  assert.equal(uploadCount(calls), 0, 'nao pode reenviar um arquivo identico ao do indice');
});

test('gate de fingerprint ainda envia quando o arquivo local mudou de verdade', async () => {
  const files = { [FILE_PATH]: { mtimeMs: 4000, size: 4096 } };
  const { bridge, calls } = makeBridge({
    files,
    localIndex: { fingerprintOf: (indexPath) => (indexPath === '/foto.jpg' ? { size: 4096, mtimeMs: 1234 } : null) },
  });

  const state = await bridge.handle({ kind: 'change', path: FILE_PATH, at: 5000 });

  assert.equal(state, 'in-sync');
  assert.equal(uploadCount(calls), 1, 'mtime diferente continua sendo novidade local');
});

test('PUT grava a linha de base no journal e o boot seguinte nao reenvia com mtime fracionario do NTFS', async () => {
  const dir = makeTempDir('tv-journal-base-');
  try {
    const journalPath = path.join(dir, 'cfapi-sync-journal.db');
    const journal = new SyncJournalStore(journalPath);
    // NTFS reports sub-millisecond mtime (1234.9); the index stores the integer
    // value the uploader sent, so both sides must agree on the same granularity.
    const files = { [FILE_PATH]: { mtimeMs: 1234.9, size: 4096 } };
    const { bridge, calls } = makeBridge({
      files,
      localIndex: { fingerprintOf: () => null },
      uploadBaseline: {
        recordUpload: async (upload) => {
          journal.upsert({
            path: upload.path,
            type: 'file',
            remoteFileId: upload.fileId,
            size: upload.size,
            remoteMtimeMs: upload.mtimeMs,
            localFileId: null,
            lastUsn: journal.lastUsn,
            localMtimeMs: upload.mtimeMs,
            pinState: 'unspecified',
            hydrated: true,
            inSync: true,
            lastError: null,
            conflictOrigin: null,
          });
          await journal.save();
        },
      },
    });

    await bridge.handle({ kind: 'create', path: FILE_PATH, at: 5000 });
    await journal.flush();
    assert.equal(uploadCount(calls), 1, 'o primeiro envio acontece');

    const previous = journal.get('foto.jpg');
    assert.ok(previous, 'o PUT precisa deixar a linha de base no journal');
    assert.equal(previous.inSync, true);
    assert.equal(previous.size, 4096);
    assert.equal(previous.localMtimeMs, 1234);
    assert.equal(previous.remoteFileId, 'file-1');
    assert.equal(JSON.parse(fs.readFileSync(journalPath, 'utf8')).entries['foto.jpg'].size, 4096,
      'a linha de base precisa estar persistida no arquivo do journal');

    // Second boot: the disk scan reports the same fractional mtime NTFS gives.
    const scanEntries = await scanDiskEntries(
      'C:/Vault',
      async () => ({ exists: true, isPlaceholder: false, hydrated: true, fileId: null, pinState: 'unspecified' }),
      async () => [{ path: 'foto.jpg', type: 'file', size: 4096, mtimeMs: 1234.9 }],
    );
    assert.equal(scanEntries.length, 1);
    assert.equal(scanEntries[0].mtimeMs, 1234,
      'a varredura do disco normaliza o mtime para ms inteiro, igual ao que o indice guarda');

    // A fresh store reads the journal from disk and discovery finds the previous
    // row, so the gathered file is not announced as a local create or edit.
    const reloaded = new SyncJournalStore(journalPath);
    const events = [];
    await runBootDiscovery({
      journal: reloaded,
      remoteEntries: [],
      diskEntries: scanEntries,
      onLocalCreate: async (p) => { events.push(['create', p]); },
      onLocalEdit: async (p) => { events.push(['edit', p]); },
      onLocalRename: async () => { events.push(['rename']); },
      onLocalDelete: async (p) => { events.push(['delete', p]); },
      onPinChange: async () => {},
    });

    assert.deepEqual(events, [], 'com a linha de base persistida o boot seguinte nao reenvia nada');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('eventos repetidos para mesmo (path, mtimeMs, size) nao recalculam fingerprint nem repetem log de skip', async () => {
  const files = { [FILE_PATH]: { mtimeMs: 1234.9, size: 4096 } };
  let fingerprintLookups = 0;
  const logs = [];
  let clock = 10_000;
  const { bridge, calls } = makeBridge({
    files,
    localIndex: {
      fingerprintOf: (indexPath) => {
        fingerprintLookups++;
        return indexPath === '/foto.jpg' ? { size: 4096, mtimeMs: 1234 } : null;
      },
    },
    log: (...args) => logs.push(args.join(' ')),
    now: () => clock,
  });

  for (let i = 0; i < 4; i++) {
    clock += 1_000;
    const state = await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
    assert.equal(state, 'in-sync');
  }

  assert.equal(uploadCount(calls), 0, 'nenhum upload deve ocorrer');
  assert.equal(fingerprintLookups, 1, 'cache curto deve evitar recalculo de fingerprint para mesmo (path, mtimeMs, size)');
  const skipLogs = logs.filter((line) => line.includes('já no índice com mesma impressão digital'));
  assert.equal(skipLogs.length, 1, 'log de skip deve ser emitido apenas uma vez dentro da janela');
});

test('apos expirar TTL do cache reavalia indice mas mantem supressao do log ate fim da janela', async () => {
  const files = { [FILE_PATH]: { mtimeMs: 1234.9, size: 4096 } };
  let fingerprintLookups = 0;
  const logs = [];
  let clock = 10_000;
  const { bridge, calls } = makeBridge({
    files,
    localIndex: {
      fingerprintOf: (indexPath) => {
        fingerprintLookups++;
        return indexPath === '/foto.jpg' ? { size: 4096, mtimeMs: 1234 } : null;
      },
    },
    log: (...args) => logs.push(args.join(' ')),
    now: () => clock,
  });

  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
  // Passa o TTL do cache (60s), mas ainda dentro da janela de log (5min)
  clock += 61_000;
  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
  // Passa a janela de log (5min)
  clock += 5 * 60_000;
  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });

  assert.equal(uploadCount(calls), 0);
  assert.equal(fingerprintLookups, 3, 'apos TTL expirar o indice deve ser reavaliado');
  const skipLogs = logs.filter((line) => line.includes('já no índice com mesma impressão digital'));
  assert.equal(skipLogs.length, 2, 'log deve reaparecer somente apos a janela de supressao');
});

test('quando mtimeMs ou size muda o arquivo sai do cache e volta a ser avaliado', async () => {
  const files = { [FILE_PATH]: { mtimeMs: 1234.9, size: 4096 } };
  let fingerprintLookups = 0;
  const logs = [];
  let clock = 10_000;
  let indexed = { size: 4096, mtimeMs: 1234 };
  const { bridge, calls } = makeBridge({
    files,
    localIndex: {
      fingerprintOf: (indexPath) => {
        fingerprintLookups++;
        return indexPath === '/foto.jpg' ? indexed : null;
      },
    },
    log: (...args) => logs.push(args.join(' ')),
    now: () => clock,
  });

  // 1) Skip inicial + cache populado
  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
  assert.equal(uploadCount(calls), 0);
  assert.equal(fingerprintLookups, 1);

  // 2) Mudanca de mtimeMs invalida cache imediatamente
  clock += 1_000;
  files[FILE_PATH] = { mtimeMs: 2000, size: 4096 };
  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
  assert.equal(uploadCount(calls), 1, 'mtimeMs diferente deve reavaliar e enviar');
  assert.equal(fingerprintLookups, 2);

  // 3) Novo fingerprint coincide com indice atualizado -> novo log permitido
  indexed = { size: 4096, mtimeMs: 2000 };
  clock += 1_000;
  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
  assert.equal(fingerprintLookups, 3);

  // 4) Mudanca de size tambem invalida cache imediatamente
  clock += 1_000;
  files[FILE_PATH] = { mtimeMs: 2000, size: 8192 };
  await bridge.handle({ kind: 'change', path: FILE_PATH, at: clock });
  assert.equal(uploadCount(calls), 2, 'size diferente deve reavaliar e enviar');
  assert.equal(fingerprintLookups, 4);

  const skipLogs = logs.filter((line) => line.includes('já no índice com mesma impressão digital'));
  assert.equal(skipLogs.length, 2, 'mudanca de fingerprint deve permitir novo log de skip');
});
