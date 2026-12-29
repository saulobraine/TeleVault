'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const ROOT = path.resolve(__dirname, '..');
const { runBootDiscovery } = require(path.join(ROOT, 'src/cfapi/discovery.js'));
const { CfApiReconciler, SuppressedPaths } = require(path.join(ROOT, 'src/cfapi/reconciler.js'));
const { SyncJournalStore } = require(path.join(ROOT, 'src/cfapi/sync-journal.js'));
const { scanDiskEntriesWithMeta } = require(path.join(ROOT, 'src/main/cfapi-materialize.js'));
const { runBackgroundBootDiscovery } = require(path.join(ROOT, 'src/main/cfapi-helpers.js'));
const { SyncRootWatcher } = require(path.join(ROOT, 'src/cfapi/watcher.js'));
const { CfApiSyncBridge } = require(path.join(ROOT, 'src/cfapi/sync-bridge.js'));
const { SyncStateTracker, toCfInSyncState } = require(path.join(ROOT, 'src/cfapi/sync-state.js'));
const { handleDelete } = require(path.join(ROOT, 'src/webdav/mutations.js'));
const { TelegramStorage } = require(path.join(ROOT, 'src/telegram/storage.js'));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function journalEntry(relPath, type = 'file', overrides = {}) {
  return {
    path: relPath,
    type,
    remoteFileId: overrides.remoteFileId ?? `rem-${relPath}`,
    size: overrides.size ?? 10,
    remoteMtimeMs: overrides.remoteMtimeMs ?? 1000,
    localFileId: overrides.localFileId ?? `loc-${relPath}`,
    lastUsn: 1,
    localMtimeMs: overrides.localMtimeMs ?? 1000,
    pinState: 'unspecified',
    hydrated: true,
    inSync: overrides.inSync ?? true,
    lastError: null,
    conflictOrigin: null,
  };
}

function diskEntryFromJournal(entry) {
  return {
    path: entry.path,
    type: entry.type,
    size: entry.size,
    mtimeMs: entry.localMtimeMs,
    localFileId: entry.localFileId,
    pinState: 'unspecified',
    hydrated: true,
    placeholderKnown: true,
  };
}

function remoteEntryFromJournal(entry) {
  return {
    path: entry.path,
    type: entry.type,
    id: entry.remoteFileId,
    size: entry.size,
    mtimeMs: entry.remoteMtimeMs,
  };
}

function makeReconcilerDeps(journal, calls, logs, extra = {}) {
  return new CfApiReconciler({
    journal,
    suppressedPaths: new SuppressedPaths(5000),
    placeholderOps: {
      createPlaceholder: async () => {},
      updatePlaceholder: async () => {},
      deletePlaceholder: async (relPath) => { calls.push(relPath); },
      renamePlaceholder: async () => {},
      copyToConflict: async () => {},
    },
    log: (...args) => logs.push(args.join(' ')),
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// (a) runBootDiscovery with diskScanComplete=false blocks all onLocalDelete
// ---------------------------------------------------------------------------
test('discovery: diskScanComplete=false bloqueia todo onLocalDelete e loga amostra', async (t) => {
  const dir = makeTempDir('tv-ds-disc-partial-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  for (let i = 0; i < 20; i++) {
    journal.upsert(journalEntry(`file-${i}.txt`));
  }

  const deleted = [];
  const logs = [];
  const diskEntries = journal.list().slice(1).map(diskEntryFromJournal);
  const remoteEntries = journal.list().map(remoteEntryFromJournal);

  await runBootDiscovery({
    journal,
    remoteEntries,
    diskEntries,
    diskScanComplete: false,
    log: (...args) => logs.push(args.join(' ')),
    onLocalCreate: async () => {},
    onLocalEdit: async () => {},
    onLocalRename: async () => {},
    onLocalDelete: async (p) => { deleted.push(p); },
    onPinChange: async () => {},
  });

  assert.deepEqual(deleted, []);
  assert.ok(logs.some((line) => line.includes('Boot discovery parcial') && line.includes('file-0.txt')));
});

// ---------------------------------------------------------------------------
// (b) runBootDiscovery circuit-breaker (>25 and >10%) blocks and logs
// ---------------------------------------------------------------------------
test('discovery: circuit-breaker bloqueia >25 delecoes mesmo abaixo de 10% e loga contagem/amostra', async (t) => {
  const dir = makeTempDir('tv-ds-disc-abs-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  const total = 300;
  for (let i = 0; i < total; i++) {
    journal.upsert(journalEntry(`f-${i}.txt`));
  }

  const all = journal.list();
  const missingCount = 26; // 26/300 = 8.67% (<10%), mas >25
  const diskEntries = all.slice(missingCount).map(diskEntryFromJournal);
  const remoteEntries = all.map(remoteEntryFromJournal);
  const deleted = [];
  const logs = [];

  await runBootDiscovery({
    journal,
    remoteEntries,
    diskEntries,
    log: (...args) => logs.push(args.join(' ')),
    onLocalCreate: async () => {},
    onLocalEdit: async () => {},
    onLocalRename: async () => {},
    onLocalDelete: async (p) => { deleted.push(p); },
    onPinChange: async () => {},
  });

  assert.deepEqual(deleted, []);
  assert.ok(logs.some((line) =>
    line.includes('Circuit-breaker de boot discovery')
    && line.includes('26/300')
    && line.includes('f-0.txt')));
});

test('discovery: circuit-breaker bloqueia >10% delecoes mesmo abaixo de 25 e loga contagem/amostra', async (t) => {
  const dir = makeTempDir('tv-ds-disc-ratio-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  for (let i = 0; i < 10; i++) {
    journal.upsert(journalEntry(`r-${i}.txt`));
  }

  const all = journal.list();
  const diskEntries = all.slice(2).map(diskEntryFromJournal); // 2/10 = 20%
  const remoteEntries = all.map(remoteEntryFromJournal);
  const deleted = [];
  const logs = [];

  await runBootDiscovery({
    journal,
    remoteEntries,
    diskEntries,
    log: (...args) => logs.push(args.join(' ')),
    onLocalCreate: async () => {},
    onLocalEdit: async () => {},
    onLocalRename: async () => {},
    onLocalDelete: async (p) => { deleted.push(p); },
    onPinChange: async () => {},
  });

  assert.deepEqual(deleted, []);
  assert.ok(logs.some((line) =>
    line.includes('Circuit-breaker de boot discovery')
    && line.includes('2/10')
    && line.includes('r-0.txt')));
});

// ---------------------------------------------------------------------------
// (c) runBootDiscovery valid small path calls onLocalDelete and logs
// ---------------------------------------------------------------------------
test('discovery: caminho valido pequeno (<=10% e <=25) chama onLocalDelete e loga', async (t) => {
  const dir = makeTempDir('tv-ds-disc-ok-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  for (let i = 0; i < 10; i++) {
    journal.upsert(journalEntry(`ok-${i}.txt`));
  }

  const all = journal.list();
  const diskEntries = all.slice(1).map(diskEntryFromJournal); // 1/10 = 10%
  const remoteEntries = all.map(remoteEntryFromJournal);
  const deleted = [];
  const logs = [];

  await runBootDiscovery({
    journal,
    remoteEntries,
    diskEntries,
    log: (...args) => logs.push(args.join(' ')),
    onLocalCreate: async () => {},
    onLocalEdit: async () => {},
    onLocalRename: async () => {},
    onLocalDelete: async (p) => { deleted.push(p); },
    onPinChange: async () => {},
  });

  assert.deepEqual(deleted, ['ok-0.txt']);
  assert.ok(logs.some((line) => line.includes('Boot discovery emitindo onLocalDelete: ok-0.txt')));
});

// ---------------------------------------------------------------------------
// (d) scanDiskEntriesWithMeta: complete vs readdir/stat error vs placeholderKnown=false
// ---------------------------------------------------------------------------
test('scanDiskEntriesWithMeta: marca complete=true quando scan e probe sao integros', async (t) => {
  const root = makeTempDir('tv-ds-scan-ok-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello');

  const send = async (msg) => {
    if (msg.action === 'getPlaceholderInfo') {
      return { ok: true, exists: true, isDir: false, isPlaceholder: false, hydrated: true, fileId: 'f1' };
    }
    return { ok: true };
  };

  const { entries, meta } = await scanDiskEntriesWithMeta(
    root,
    send,
    async () => [{ path: 'a.txt', type: 'file', size: 5, mtimeMs: 100 }],
  );

  assert.equal(entries.length, 1);
  assert.equal(meta.complete, true);
  assert.equal(meta.partial, false);
  assert.equal(meta.skippedDirs, 0);
  assert.equal(meta.skippedFiles, 0);
  assert.equal(meta.errors.length, 0);
});

test('scanDiskEntriesWithMeta: marca partial=true quando placeholderKnown=false', async (t) => {
  const root = makeTempDir('tv-ds-scan-probe-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'b.txt'), 'hello');

  const send = async () => ({ ok: false, error: 'rpc timeout' });
  const { entries, meta } = await scanDiskEntriesWithMeta(
    root,
    send,
    async () => [{ path: 'b.txt', type: 'file', size: 5, mtimeMs: 100 }],
  );

  assert.equal(entries.length, 1);
  assert.equal(entries[0].placeholderKnown, false);
  assert.equal(meta.complete, false);
  assert.equal(meta.partial, true);
  assert.equal(meta.skippedFiles, 1);
  assert.ok(meta.errors.some((e) => e.includes('placeholder probe unknown: b.txt')));
});

test('scanDiskEntriesWithMeta: marca partial=true em erro de readdir e stat no fallback cloud files', async (t) => {
  const root = makeTempDir('tv-ds-scan-fs-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const brokenDir = path.join(root, 'sub');
  const brokenFile = path.join(root, 'bad.txt');
  fs.mkdirSync(brokenDir);
  fs.writeFileSync(brokenFile, 'x');

  const origReaddir = fs.promises.readdir;
  const origStat = fs.promises.stat;
  t.after(() => {
    fs.promises.readdir = origReaddir;
    fs.promises.stat = origStat;
  });

  fs.promises.readdir = async (target, opts) => {
    const norm = String(target).replace(/\\/g, '/');
    if (norm.endsWith('/sub')) {
      const err = new Error('permission denied');
      err.code = 'EPERM';
      throw err;
    }
    return origReaddir.call(fs.promises, target, opts);
  };
  fs.promises.stat = async (target, opts) => {
    const norm = String(target).replace(/\\/g, '/');
    if (norm.endsWith('/bad.txt')) {
      const err = new Error('device busy');
      err.code = 'EBUSY';
      throw err;
    }
    return origStat.call(fs.promises, target, opts);
  };

  const send = async (msg) => {
    if (msg.action === 'getPlaceholderInfo') {
      const isDir = msg.path === '' || msg.path === 'sub';
      return { ok: true, exists: true, isDir, isPlaceholder: true, hydrated: true };
    }
    return { ok: true };
  };

  const { meta } = await scanDiskEntriesWithMeta(
    root,
    send,
    async () => [
      { path: '', type: 'dir', size: 0, mtimeMs: 0, cloudFilesReparsePoint: true },
    ],
  );

  assert.equal(meta.complete, false);
  assert.equal(meta.partial, true);
  assert.ok(meta.skippedDirs >= 1, `expected skippedDirs>=1, got ${meta.skippedDirs}`);
  assert.ok(meta.skippedFiles >= 1, `expected skippedFiles>=1, got ${meta.skippedFiles}`);
  assert.ok(meta.errors.some((e) => e.includes('readdir failed: sub')));
  assert.ok(meta.errors.some((e) => e.includes('stat failed: bad.txt')));
});

// ---------------------------------------------------------------------------
// (e) runBackgroundBootDiscovery onLocalDelete revalidation
// ---------------------------------------------------------------------------
function makeBootDiscoveryDeps(syncRoot, journal, send, logs, forwarded, extra = {}) {
  const nodes = journal.list().map((entry) => ({
    path: `/${entry.path}`,
    type: entry.type,
    size: entry.size,
    mtime: entry.remoteMtimeMs,
    fileId: entry.remoteFileId,
    parts: [],
  }));
  return {
    syncRootPath: syncRoot,
    journal,
    indexStore: {
      allNodes: () => nodes,
      get: (p) => nodes.find((n) => n.path === p) || null,
    },
    send,
    log: (...args) => logs.push(args.join(' ')),
    forwardEvent: async (evt) => { forwarded.push(evt); },
    ...extra,
  };
}

test('onLocalDelete: lstat existente aborta e loga "Ignorando delete local falso"', async (t) => {
  const syncRoot = makeTempDir('tv-ds-reval-exists-');
  const journalDir = makeTempDir('tv-ds-reval-j1-');
  t.after(() => {
    fs.rmSync(syncRoot, { recursive: true, force: true });
    fs.rmSync(journalDir, { recursive: true, force: true });
  });

  // 10 entries in journal, 9 present in disk scan -> target.txt missing from scan (10% <= 10%),
  // YET target.txt actually exists on disk when lstat runs!
  const journal = new SyncJournalStore(path.join(journalDir, 'journal.json'));
  for (let i = 0; i < 10; i++) {
    const name = i === 0 ? 'target.txt' : `keep-${i}.txt`;
    journal.upsert(journalEntry(name));
    fs.writeFileSync(path.join(syncRoot, name), 'data');
  }

  const origSpawn = require(path.join(ROOT, 'src/main/cfapi-materialize.js')).scanDiskEntries;
  assert.ok(origSpawn);

  const logs = [];
  const forwarded = [];
  const origReaddir = fs.promises.readdir;
  t.after(() => { fs.promises.readdir = origReaddir; });
  // Make scanDiskEntries miss target.txt during initial listing via fake child_process?
  // Easier: stub fs.promises.lstat only for error/exists tests while hiding target.txt from the real worker via a separate dir.
  // Actually target.txt IS missing from scan when we run scan on a symlink or we just remove it right before?
  // Better: temporarily rename? No, we want lstat to see it during onLocalDelete, so use a real wrapper on fs.promises.lstat.
  fs.unlinkSync(path.join(syncRoot, 'target.txt'));
  const origLstat = fs.promises.lstat;
  t.after(() => { fs.promises.lstat = origLstat; });
  fs.promises.lstat = async (target, opts) => {
    if (String(target).replace(/\\/g, '/').endsWith('/target.txt')) {
      return { isDirectory: () => false, isFile: () => true };
    }
    return origLstat.call(fs.promises, target, opts);
  };

  const send = async (msg) => {
    if (msg.action === 'queryUsnJournal') throw new Error('0x80070001');
    if (msg.action === 'getPlaceholderInfo') {
      return { ok: true, exists: true, isDir: false, isPlaceholder: false, hydrated: true, fileId: 'f' };
    }
    return { ok: true };
  };

  await runBackgroundBootDiscovery(makeBootDiscoveryDeps(syncRoot, journal, send, logs, forwarded));

  assert.deepEqual(forwarded.filter((e) => e.event === 'deleteCompleted'), []);
  assert.ok(logs.some((line) => line.includes('Ignorando delete local falso: target.txt') && line.includes('ainda existe no disco')));
});

test('onLocalDelete: EPERM/EBUSY no lstat aborta e loga erro', async (t) => {
  for (const code of ['EPERM', 'EBUSY']) {
    const syncRoot = makeTempDir(`tv-ds-reval-${code}-`);
    const journalDir = makeTempDir(`tv-ds-reval-j-${code}-`);
    t.after(() => {
      fs.rmSync(syncRoot, { recursive: true, force: true });
      fs.rmSync(journalDir, { recursive: true, force: true });
    });

    const journal = new SyncJournalStore(path.join(journalDir, 'journal.json'));
    for (let i = 0; i < 10; i++) {
      const name = i === 0 ? 'target.txt' : `keep-${i}.txt`;
      journal.upsert(journalEntry(name));
      if (i !== 0) fs.writeFileSync(path.join(syncRoot, name), 'data');
    }

    const origLstat = fs.promises.lstat;
    fs.promises.lstat = async (target, opts) => {
      if (String(target).replace(/\\/g, '/').endsWith('/target.txt')) {
        const err = new Error(`mock ${code}`);
        err.code = code;
        throw err;
      }
      return origLstat.call(fs.promises, target, opts);
    };

    const logs = [];
    const forwarded = [];
    const send = async (msg) => {
      if (msg.action === 'queryUsnJournal') throw new Error('0x80070001');
      if (msg.action === 'getPlaceholderInfo') {
        return { ok: true, exists: true, isDir: false, isPlaceholder: false, hydrated: true, fileId: 'f' };
      }
      return { ok: true };
    };

    try {
      await runBackgroundBootDiscovery(makeBootDiscoveryDeps(syncRoot, journal, send, logs, forwarded));
    } finally {
      fs.promises.lstat = origLstat;
    }

    assert.deepEqual(forwarded.filter((e) => e.event === 'deleteCompleted'), [], `code=${code}`);
    assert.ok(logs.some((line) => line.includes('Ignorando delete local falso: target.txt') && line.includes(code)), `code=${code}`);
  }
});

test('onLocalDelete: ENOENT + placeholder exists:true ou erro aborta; exists:false prossegue', async (t) => {
  const cases = [
    { name: 'exists-true', probe: async () => ({ ok: true, exists: true }), shouldForward: false },
    { name: 'probe-error', probe: async () => { throw new Error('sidecar dead'); }, shouldForward: false },
    { name: 'exists-false', probe: async () => ({ ok: true, exists: false }), shouldForward: true },
  ];

  for (const tc of cases) {
    const syncRoot = makeTempDir(`tv-ds-reval-${tc.name}-`);
    const journalDir = makeTempDir(`tv-ds-reval-j-${tc.name}-`);
    t.after(() => {
      fs.rmSync(syncRoot, { recursive: true, force: true });
      fs.rmSync(journalDir, { recursive: true, force: true });
    });

    const journal = new SyncJournalStore(path.join(journalDir, 'journal.json'));
    for (let i = 0; i < 10; i++) {
      const name = i === 0 ? 'target.txt' : `keep-${i}.txt`;
      journal.upsert(journalEntry(name));
      if (i !== 0) fs.writeFileSync(path.join(syncRoot, name), 'data');
    }

    const logs = [];
    const forwarded = [];
    const send = async (msg) => {
      if (msg.action === 'queryUsnJournal') throw new Error('0x80070001');
      if (msg.action === 'getPlaceholderInfo') {
        if (msg.path === 'target.txt') return tc.probe();
        return { ok: true, exists: true, isDir: false, isPlaceholder: false, hydrated: true, fileId: 'f' };
      }
      return { ok: true };
    };

    await runBackgroundBootDiscovery(makeBootDiscoveryDeps(syncRoot, journal, send, logs, forwarded));

    if (tc.shouldForward) {
      assert.deepEqual(forwarded.filter((e) => e.event === 'deleteCompleted'), [{ event: 'deleteCompleted', path: 'target.txt' }], tc.name);
    } else {
      assert.deepEqual(forwarded.filter((e) => e.event === 'deleteCompleted'), [], tc.name);
      assert.ok(logs.some((line) => line.includes('Ignorando delete local falso: target.txt')), tc.name);
    }
  }
});

// ---------------------------------------------------------------------------
// (f) CfApiReconciler guards + valid deepest-first deletion
// ---------------------------------------------------------------------------
test('CfApiReconciler: bloqueia remoteEntries=[] com journal inSync', async (t) => {
  const dir = makeTempDir('tv-ds-rec-empty-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  journal.upsert(journalEntry('a.txt'));

  const calls = [];
  const logs = [];
  const reconciler = makeReconcilerDeps(journal, calls, logs);

  await reconciler.reconcile([]);
  assert.deepEqual(calls, []);
  assert.equal(journal.list().length, 1);
  assert.ok(logs.some((line) => line.includes('remoteEntries=0')));
});

test('CfApiReconciler: bloqueia truncamento >25 (mesmo <=10%) e >10%', async (t) => {
  // >25 case
  const dir1 = makeTempDir('tv-ds-rec-abs-');
  t.after(() => fs.rmSync(dir1, { recursive: true, force: true }));
  const journal1 = new SyncJournalStore(path.join(dir1, 'journal.json'));
  for (let i = 0; i < 300; i++) journal1.upsert(journalEntry(`f-${i}.txt`));
  const remote1 = journal1.list().slice(26).map(remoteEntryFromJournal);
  const calls1 = [];
  const logs1 = [];
  await makeReconcilerDeps(journal1, calls1, logs1).reconcile(remote1);
  assert.deepEqual(calls1, []);
  assert.ok(logs1.some((line) => line.includes('26/300')));

  // >10% case
  const dir2 = makeTempDir('tv-ds-rec-ratio-');
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const journal2 = new SyncJournalStore(path.join(dir2, 'journal.json'));
  for (let i = 0; i < 10; i++) journal2.upsert(journalEntry(`r-${i}.txt`));
  const remote2 = journal2.list().slice(2).map(remoteEntryFromJournal);
  const calls2 = [];
  const logs2 = [];
  await makeReconcilerDeps(journal2, calls2, logs2).reconcile(remote2);
  assert.deepEqual(calls2, []);
  assert.ok(logs2.some((line) => line.includes('2/10')));
});

test('CfApiReconciler: deleta subarvore deepest-first dentro dos defaults (3/30 = 10%)', async (t) => {
  const dir = makeTempDir('tv-ds-rec-deep-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new SyncJournalStore(path.join(dir, 'journal.json'));
  journal.upsert(journalEntry('docs', 'dir'));
  journal.upsert(journalEntry('docs/sub', 'dir'));
  journal.upsert(journalEntry('docs/sub/a.txt', 'file'));
  const remote = [];
  for (let i = 0; i < 27; i++) {
    const entry = journalEntry(`keep-${i}.txt`, 'file');
    journal.upsert(entry);
    remote.push(remoteEntryFromJournal(entry));
  }

  const calls = [];
  const logs = [];
  await makeReconcilerDeps(journal, calls, logs).reconcile(remote);
  assert.deepEqual(calls, ['docs/sub/a.txt', 'docs/sub', 'docs']);
});

// ---------------------------------------------------------------------------
// (g) SyncRootWatcher recursive mode
// ---------------------------------------------------------------------------
function makeRecursiveWatcher(root, onEvent, log, statImpl) {
  let cb = null;
  const watcher = new SyncRootWatcher({
    syncRootPath: root,
    onEvent,
    log,
    recursive: true,
    debounceMs: 10,
    now: () => 1000,
    isPlaceholder: async () => false,
    fsOps: {
      watch(_dir, _opts, callback) {
        cb = callback;
        return { close() { cb = null; } };
      },
      readdirSync: () => [],
      readdir: async () => [],
      statSync: () => ({ isDirectory: () => false }),
      stat: statImpl,
    },
  });
  return {
    watcher,
    fire(name) {
      assert.ok(cb, 'recursive watcher callback should be attached');
      cb('rename', name);
    },
  };
}

test('SyncRootWatcher recursivo: EBUSY/EPERM nao emite delete e loga', async (t) => {
  for (const code of ['EBUSY', 'EPERM']) {
    const root = makeTempDir(`tv-ds-w-${code}-`);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const events = [];
    const logs = [];
    const { watcher, fire } = makeRecursiveWatcher(
      root,
      (e) => events.push(e),
      (...args) => logs.push(args.join(' ')),
      async () => {
        const err = new Error(`mock ${code}`);
        err.code = code;
        throw err;
      },
    );
    await watcher.start();
    t.after(() => watcher.stop());
    watcher._pairer._addKnown(path.join(root, 'known.txt').replace(/\\/g, '/'));
    fire('known.txt');
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(events.filter((e) => e.kind === 'delete').length, 0, code);
    assert.ok(logs.some((line) => line.includes('delete suprimido') && line.includes(code)), code);
  }
});

test('SyncRootWatcher recursivo: ENOENT desconhecido nao emite delete; conhecido emite', async (t) => {
  let nowMs = 1000;
  function makeRecursiveWatcher(root, onEvent, log, statImpl) {
    let cb = null;
    const watcher = new SyncRootWatcher({
      syncRootPath: root,
      onEvent,
      log,
      recursive: true,
      debounceMs: 10,
      renameWindowMs: 20,
      now: () => nowMs,
      isPlaceholder: async () => false,
      fsOps: {
        watch(_dir, _opts, callback) {
          cb = callback;
          return { close() { cb = null; } };
        },
        readdirSync: () => [],
        readdir: async () => [],
        statSync: () => ({ isDirectory: () => false }),
        stat: statImpl,
      },
    });
    return {
      watcher,
      fire(name) {
        assert.ok(cb, 'recursive watcher callback should be attached');
        cb('rename', name);
      },
    };
  }
  const root = makeTempDir('tv-ds-w-enoent-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const events = [];
  const logs = [];
  const { watcher, fire } = makeRecursiveWatcher(
    root,
    (e) => events.push(e),
    (...args) => logs.push(args.join(' ')),
    async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  );
  await watcher.start();
  t.after(() => watcher.stop());

  fire('unknown.txt');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(events.filter((e) => e.kind === 'delete').length, 0);
  assert.ok(logs.some((line) => line.includes('caminho não conhecido')));

  const knownFull = path.join(root, 'known.txt').replace(/\\/g, '/');
  watcher._pairer._addKnown(knownFull);
  fire('known.txt');
  await new Promise((r) => setTimeout(r, 2250));
  assert.equal(events.filter((e) => e.kind === 'delete' && e.path.endsWith('/known.txt')).length, 1);
});

// ---------------------------------------------------------------------------
// (h) CfApiSyncBridge _handleDelete circuit-breaker, latch/cooldown, reset, stale
// ---------------------------------------------------------------------------
function makeDeleteBridge(opts = {}) {
  let nowMs = opts.startMs ?? 1000;
  const deleted = [];
  const logs = [];
  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath: 'C:/Vault',
    fs: {
      stat: () => ({ isDirectory: () => false, mtimeMs: 1, size: 1 }),
      exists: () => false,
      isOpenForWriting: () => false,
    },
    tracker,
    uploads: {
      uploadFile: async () => ({ fileId: 'f', encSize: 1, size: 1 }),
      deleteFile: async (p) => { deleted.push(p); },
      renameFile: async () => {},
      conflictCopy: async () => ({ fileId: 'c', encSize: 1, size: 1 }),
    },
    placeholders: { setInSyncState: async () => {} },
    toCfInSyncState,
    log: (...args) => logs.push(args.join(' ')),
    now: () => nowMs,
    maxDeletesPerWindow: opts.maxDeletesPerWindow ?? 2,
    deleteWindowMs: opts.deleteWindowMs ?? 1000,
    deleteBreakerCooldownMs: opts.deleteBreakerCooldownMs ?? 5000,
  });
  return {
    bridge,
    deleted,
    logs,
    advance(ms) { nowMs += ms; },
  };
}

test('CfApiSyncBridge: circuit-breaker, cooldown latch, resetDeleteBreaker e log de delete', async () => {
  const { bridge, deleted, logs, advance } = makeDeleteBridge({
    maxDeletesPerWindow: 2,
    deleteWindowMs: 1000,
    deleteBreakerCooldownMs: 5000,
  });

  await bridge.handle({ kind: 'delete', path: 'C:/Vault/1.txt', at: 1000 });
  await bridge.handle({ kind: 'delete', path: 'C:/Vault/2.txt', at: 1000 });
  assert.deepEqual(deleted, ['C:/Vault/1.txt', 'C:/Vault/2.txt']);
  assert.ok(logs.some((l) => l.includes('CfApi sync: processando delete: C:/Vault/1.txt')));

  // 3rd delete trips breaker and sets cooldown latch
  await bridge.handle({ kind: 'delete', path: 'C:/Vault/3.txt', at: 1000 });
  assert.equal(deleted.length, 2);
  assert.ok(logs.some((l) => l.includes('circuit-breaker de delete acionado')));

  // Even past the 1s sliding window, cooldown (5s) keeps blocking
  advance(2000);
  await bridge.handle({ kind: 'delete', path: 'C:/Vault/4.txt', at: 3000 });
  assert.equal(deleted.length, 2);
  assert.ok(logs.some((l) => l.includes('circuit-breaker de delete em cooldown')));

  // Explicit reset unlocks immediately
  bridge.resetDeleteBreaker();
  await bridge.handle({ kind: 'delete', path: 'C:/Vault/5.txt', at: 3000 });
  assert.deepEqual(deleted, ['C:/Vault/1.txt', 'C:/Vault/2.txt', 'C:/Vault/5.txt']);
});

test('CfApiSyncBridge: evento stale no _handleDelete nao consome cota', async () => {
  const { bridge, deleted } = makeDeleteBridge({
    maxDeletesPerWindow: 1,
    deleteWindowMs: 1000,
    deleteBreakerCooldownMs: 5000,
  });

  // Bump seq so seq=1 is stale for C:/Vault/a.txt
  bridge._pathSeq.set('C:/Vault/a.txt', 2);
  const res = await bridge._handleDelete({ kind: 'delete', path: 'C:/Vault/a.txt', at: 1000 }, ['C:/Vault/a.txt'], 1);
  assert.equal(res, 'not-in-sync');
  assert.equal(deleted.length, 0);

  // Quota of 1 must still be intact
  await bridge.handle({ kind: 'delete', path: 'C:/Vault/b.txt', at: 1000 });
  assert.deepEqual(deleted, ['C:/Vault/b.txt']);
});

// ---------------------------------------------------------------------------
// (i) Observability: handleDelete (WebDAV) and deleteMessages (Telegram)
// ---------------------------------------------------------------------------
test('WebDAV handleDelete loga path, removido, partes e rev', async () => {
  const logs = [];
  let statusCode = 0;
  const res = {
    writeHead(code) { statusCode = code; },
    end() {},
  };
  const req = Readable.from([]);
  const ctx = {
    storage: {},
    index: {
      get: (p) => (p === '/foto.jpg' ? { path: '/foto.jpg', parts: [{ msgId: 10 }, { msgId: 11 }] } : null),
      remove: () => [{ msgId: 10 }, { msgId: 11 }],
      revision: () => 42,
    },
    hooks: { beforeDelete: () => true },
    log: (...args) => logs.push(args.join(' ')),
  };

  await handleDelete(ctx, req, res, '/foto.jpg');
  assert.equal(statusCode, 204);
  assert.ok(logs.some((line) =>
    line.includes('/foto.jpg')
    && line.includes('removido=1')
    && line.includes('partes=2')
    && line.includes('rev=42')));
});

test('TelegramStorage.deleteMessages loga count, sample e ref', async () => {
  const logs = [];
  const invoked = [];
  const storage = Object.create(TelegramStorage.prototype);
  storage.log = (...args) => logs.push(args.join(' '));
  storage.peer = { className: 'InputPeerChannel' };
  storage._msgCache = new Map();
  storage.client = {
    invoke: async (req) => { invoked.push(req); },
  };

  await storage.deleteMessages([101, 102, 102, 103], null);
  assert.equal(invoked.length, 1);
  assert.ok(logs.some((line) =>
    line.includes('deleteMessages')
    && line.includes('count=3')
    && line.includes('sample=[101,102,103]')
    && line.includes('ref=primary')));
});
