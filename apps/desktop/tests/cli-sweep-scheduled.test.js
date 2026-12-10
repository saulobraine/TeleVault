'use strict';
// Scheduled/wa­pper invocation proof (TEMP/fakes only): an external scheduler
// triggers the sweep command; a concurrent writer re-references a journaled
// part between journaling and the sweep read; the guard must retain it.
// Also proves: dry-run via wrapper never deletes, and a second sweep after
// de-referencing deletes exactly the orphan.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const DESKTOP_DIR = process.env.TELEVAULT_DESKTOP_DIR
  ? path.resolve(process.env.TELEVAULT_DESKTOP_DIR)
  : path.resolve(__dirname, '..');
const cli = require(path.join(DESKTOP_DIR, 'scripts', 'televault-cli.js'));
const runtimeMod = require(path.join(DESKTOP_DIR, 'src', 'cfapi', 'sync-headless-runtime.js'));
const { IndexStore } = require(path.join(DESKTOP_DIR, 'src', 'index-store.js'));
const { OrphanDeleteJournal } = require(path.join(DESKTOP_DIR, 'src', 'webdav', 'orphan-journal.js'));

const ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';
function emptyStream() { return new Readable({ read() { this.push(null); } }); }
function node(p, overrides = {}) {
  return { path: p, type: 'file', size: 10, mtime: 100, fileId: `fid-${p}`, parts: [{ msgId: 1, size: 10, chat: { type: 'channel', id: 1 } }], ...overrides };
}

test('agendado: escritor concorrente re-referencia parte jornalizada — sweep a retém', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-sched-'));
  try {
    // Journal the orphan first (as finalize would on publish).
    const orphan = { msgId: 555, size: 10, chat: { type: 'channel', id: 1 }, dono: true };
    await runtimeMod.journalHeadlessOrphans(dir, [orphan], () => {});
    const journalFile = path.join(dir, 'checkpoints', 'orphan-deletes.json');
    assert.ok(fs.existsSync(journalFile), 'journal persistido antes do sweep agendado');

    // Concurrent writer publishes a NEWER remote index re-referencing 555.
    const remoteWithPart = {
      rev: 7, meta: {},
      nodes: [node('/a.txt', { parts: [orphan] })],
    };
    let current = { msgId: 70, json: remoteWithPart };
    const deletes = [];
    const telegram = {
      async findLatestIndex(known) {
        if (known && known === current.msgId) return { msgId: current.msgId, same: true };
        return { msgId: current.msgId, data: current.json };
      },
      async deleteMessages(ids) { deletes.push(...ids); },
      async disconnect() {},
    };
    const index = new IndexStore(path.join(dir, 'i.json'));
    index.fromJSON({ nodes: [node('/a.txt', { parts: [{ msgId: 1, size: 10, chat: { type: 'channel', id: 1 } }] })], meta: {} });
    const rt = runtimeMod.createHeadlessRuntimeCore({
      syncRoot: ROOT, tempDir: dir, masterKey: Buffer.alloc(32, 7), index,
      baseJson: { nodes: [], meta: {} }, localJson: { nodes: [], meta: {} },
      telegram,
      lstat: async () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, size: 0, mtimeMs: 0 }),
      scanLocal: async () => [],
      openRegularFile: async () => ({ stream: emptyStream(), size: 0, verifyUnchanged: async () => true }),
      put: async () => {}, disposeResources: async () => {},
      allowUploads: true, rootIdentity: { dev: 1, ino: 2 }, log: () => {},
    });

    // Scheduled execute: reads FRESH reference (writer already landed) -> retain.
    const parsed = cli.parseCliArgs(['sweep-orphans', ROOT, '--execute']);
    const result = await cli.executeSweepOrphansCommand(parsed, {
      stdout: () => {},
      runtime: rt,
    });
    assert.equal(result.executed, true);
    assert.deepEqual(deletes, [], 'guarda: parte re-referenciada pelo escritor NÃO é apagada');
    const journal = new OrphanDeleteJournal(path.join(dir, 'checkpoints'));
    assert.deepEqual((await journal.load()).map((p) => p.msgId), [555], 'journal retém a parte viva');

    // Writer drops the reference; next scheduled sweep deletes exactly it.
    current = { msgId: 71, json: { rev: 8, nodes: [], meta: {} } };
    await rt.sweepOrphanDeletes();
    assert.deepEqual(deletes, [555]);
    assert.deepEqual(await journal.load(), []);
    await rt.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agendado: dry-run do wrapper nunca deleta nem toca o journal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-sched-dry-'));
  try {
    const orphan = { msgId: 777, size: 5, chat: { type: 'channel', id: 1 }, dono: true };
    await runtimeMod.journalHeadlessOrphans(dir, [orphan], () => {});
    const journalFile = path.join(dir, 'checkpoints', 'orphan-deletes.json');
    const before = fs.readFileSync(journalFile, 'utf8');
    let factoryCalls = 0;
    const originalExit = process.exitCode;
    try {
      process.exitCode = 0;
      await cli.runCli(['sweep-orphans', ROOT], {
        stdout: () => {},
        async createRuntime() { factoryCalls++; throw new Error('dry-run não constrói'); },
      });
      assert.equal(process.exitCode, 0);
    } finally {
      process.exitCode = originalExit;
    }
    assert.equal(factoryCalls, 0);
    assert.equal(fs.readFileSync(journalFile, 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manual documentada existe e cita dry-run default + --execute', () => {
  // Test at apps/desktop/tests/ -> repo root is ../.. ; DESKTOP_DIR override keeps working.
  const docPath = path.join(DESKTOP_DIR, '..', '..', 'docs', 'SWEEP-ORPHANS.md');
  assert.ok(fs.existsSync(docPath), 'docs/SWEEP-ORPHANS.md deve existir');
  const text = fs.readFileSync(docPath, 'utf8');
  assert.match(text, /sweep-orphans/);
  assert.match(text, /--execute/);
  assert.match(text, /dry-run/);
});
