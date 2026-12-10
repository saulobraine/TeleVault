'use strict';
// P0: orphan journal is durable (profile checkpointDir, not ephemeral tempDir).
// Proves: journal survives runtime close + temp cleanup; a NEW runtime/process
// sharing the checkpointDir sweeps (deletes) the orphan; dry-run untouched.
// TEMP/fakes only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const DESKTOP_DIR = process.env.TELEVAULT_DESKTOP_DIR
  ? path.resolve(process.env.TELEVAULT_DESKTOP_DIR)
  : path.resolve(__dirname, '..');
const runtimeMod = require(path.join(DESKTOP_DIR, 'src', 'cfapi', 'sync-headless-runtime.js'));
const { createHeadlessRuntimeCore } = runtimeMod;
const { IndexStore } = require(path.join(DESKTOP_DIR, 'src', 'index-store.js'));
const { OrphanDeleteJournal } = require(path.join(DESKTOP_DIR, 'src', 'webdav', 'orphan-journal.js'));
const cli = require(path.join(DESKTOP_DIR, 'scripts', 'televault-cli.js'));

const ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';
function emptyStream() { return new Readable({ read() { this.push(null); } }); }
function node(p, overrides = {}) {
  return { path: p, type: 'file', size: 10, mtime: 100, fileId: `fid-${p}`, parts: [{ msgId: 1, size: 10, chat: { type: 'channel', id: 1 } }], ...overrides };
}
function fakeTelegram(initial) {
  let current = initial;
  const calls = { deletes: [] };
  return {
    calls,
    setRemote(json, msgId) { current = { msgId, json }; },
    async findLatestIndex(known) {
      if (!current) return null;
      if (known && known === current.msgId) return { msgId: current.msgId, same: true };
      return { msgId: current.msgId, data: current.json };
    },
    async backupIndex(json) { current = { msgId: 999, json }; return 999; },
    async deleteMessages(ids) { calls.deletes.push(...ids); },
    async disconnect() {},
  };
}
function makeRuntime({ telegram, index, tempDir, checkpointDir, baseJson, localJson }) {
  return createHeadlessRuntimeCore({
    syncRoot: ROOT, tempDir, checkpointDir,
    masterKey: Buffer.alloc(32, 7), index,
    baseJson: baseJson ?? { nodes: [], meta: {} }, localJson: localJson ?? { nodes: [], meta: {} },
    telegram,
    lstat: async () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, size: 0, mtimeMs: 0 }),
    scanLocal: async () => [{ path: 'a.txt', abs: path.join(ROOT, 'a.txt'), size: 20, mtimeMs: 200 }],
    openRegularFile: async () => ({ stream: emptyStream(), size: 0, verifyUnchanged: async () => true }),
    put: async (_abs, _exp, opened) => { opened.stream.destroy(); index.putFile('/a.txt', { size: 20, parts: [{ msgId: 888, size: 20, chat: { type: 'channel', id: 1 } }], mtime: 200 }); },
    disposeResources: async () => { fs.rmSync(tempDir, { recursive: true, force: true }); },
    allowUploads: true, rootIdentity: { dev: 1, ino: 2 }, log: () => {},
  });
}
async function waitJob(runtime, jobId) {
  let job;
  for (let i = 0; i < 200; i++) {
    job = runtime.getStatus(jobId);
    if (job && !['queued', 'running', 'cancelling'].includes(job.state)) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return job;
}

test('P0: journal sobrevive ao close; runtime novo deleta o órfão; dry-run intacto', async () => {
  const profileCheckpoint = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p0-profile-'));
  const temp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p0-temp1-'));
  const replacedPart = { msgId: 111, size: 10, chat: { type: 'channel', id: 1 }, dono: true };
  const remoteNode = node('/a.txt', { parts: [replacedPart] });
  const tg = fakeTelegram({ msgId: 30, json: { rev: 1, nodes: [remoteNode], meta: {} } });
  const index1 = new IndexStore(path.join(temp1, 'i.json'));
  index1.fromJSON({ nodes: [remoteNode], meta: {} });
  const baseDoc = { nodes: [node('/a.txt', { parts: [replacedPart] })], meta: {} };
  const rt1 = makeRuntime({
    telegram: tg, index: index1, tempDir: temp1, checkpointDir: profileCheckpoint,
    baseJson: baseDoc, localJson: baseDoc,
  });
  const preview = await rt1.preview({ direction: 'local-to-cloud', scope: { kind: 'selected', paths: ['/a.txt'] } });
  // baseJson empty in makeRuntime: first-run eligible (no remote base conflict).
  const started = await rt1.start(preview.planId, preview.planRevision);
  const job = await waitJob(rt1, started.jobId);
  assert.equal(job.state, 'completed', JSON.stringify(job.items));
  assert.equal((await rt1.finalize()).status, 'published');
  assert.deepEqual(tg.calls.deletes, [], 'nada deletado inline');
  const journalFile = path.join(profileCheckpoint, 'orphan-deletes.json');
  assert.ok(fs.existsSync(journalFile), 'journal durável existe no checkpointDir do perfil');
  const beforeBytes = fs.readFileSync(journalFile, 'utf8');
  // Dry-run via CLI command must not touch it (and not even need a runtime).
  const dry = await cli.executeSweepOrphansCommand(cli.parseCliArgs(['sweep-orphans', ROOT]), { stdout: () => {} });
  assert.equal(dry.executed, false);
  assert.equal(fs.readFileSync(journalFile, 'utf8'), beforeBytes, 'dry-run preserva o journal');
  // Close runtime 1 — ephemeral tempDir dies, durable checkpointDir survives.
  await rt1.close();
  assert.equal(fs.existsSync(temp1), false, 'temp efêmero foi limpo no close');
  assert.equal(fs.readFileSync(journalFile, 'utf8'), beforeBytes, 'journal sobrevive ao close');

  // NEW runtime/process sharing the durable checkpointDir sweeps the orphan.
  const temp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p0-temp2-'));
  const index2 = new IndexStore(path.join(temp2, 'i.json'));
  index2.fromJSON({ nodes: [], meta: {} });
  const rt2 = makeRuntime({ telegram: tg, index: index2, tempDir: temp2, checkpointDir: profileCheckpoint });
  await rt2.sweepOrphanDeletes();
  assert.deepEqual(tg.calls.deletes, [111], 'sweep do runtime novo deleta o órfão sobrevivente');
  assert.deepEqual(await new OrphanDeleteJournal(profileCheckpoint).load(), []);
  await rt2.close();
  fs.rmSync(profileCheckpoint, { recursive: true, force: true });
});

test('P0 factory default: checkpointDir cai para dataDir/checkpoints (não tempDir)', async () => {
  // Source-level contract: factory derives journal dir from opts.dataDir and
  // passes it to BOTH DriveServer and the core, never under tempDir.
  // Normalize CRLF->LF: windows-latest checkouts materialize CRLF and broke the
  // multi-line order regex below (CI 48616788083); invariant unchanged.
  const normalizeEol = (text) => text.replace(/\r\n/g, '\n');
  const src = normalizeEol(fs.readFileSync(path.join(DESKTOP_DIR, 'src', 'cfapi', 'sync-headless-runtime.ts'), 'utf8'));
  assert.match(src, /opts\.checkpointDir \?\? path\.join\(opts\.dataDir, 'checkpoints'\)/);
  assert.match(src, /checkpointDir,\n\s+masterKey,/);
  // CLI entrypoint routes the profile checkpoint dir explicitly.
  const cliSrc = normalizeEol(fs.readFileSync(path.join(DESKTOP_DIR, 'scripts', 'televault-cli.ts'), 'utf8'));
  assert.match(cliSrc, /checkpointDir: parsed\.checkpointDir/);
});
