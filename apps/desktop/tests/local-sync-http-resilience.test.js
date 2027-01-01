'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalRootStore } = require('../src/local-sync/folder-store');
const { LocalFolderSyncManager } = require('../src/local-sync/manager');

function setup(mode, fileEntries, remoteFiles = []) {
  let roots = [];
  const store = new LocalRootStore({ getRoots: () => roots, saveRoots: (next) => { roots = next; }, getProtectedRoots: () => ['C:\\data'], hostname: 'TEST', systemDrive: 'C:' });
  const root = store.add({ localPath: 'D:\\Data', mode });
  const dirs = new Set(['d:\\data']);
  const files = new Map(Object.entries(fileEntries).map(([name, info]) => [`d:\\data\\${name}`.toLowerCase(), { originalPath: `D:\\Data\\${name}`, ...info }]));
  const journalFiles = new Map();
  const fsAdapter = {
    async exists(p) { return dirs.has(p.toLowerCase()) || files.has(p.toLowerCase()); },
    async lstat(p) { const f = files.get(p.toLowerCase()); if (f) return { isDirectory: false, isFile: true, isSymbolicLink: false, size: f.size, mtimeMs: f.mtimeMs }; if (dirs.has(p.toLowerCase())) return { isDirectory: true, isFile: false, isSymbolicLink: false, size: 0, mtimeMs: 0 }; const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
    async readdir(p) { if (!dirs.has(p.toLowerCase())) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return [...files.values()].map((f) => ({ name: f.originalPath.split('\\').at(-1), isDirectory: false, isFile: true, isSymbolicLink: false })); },
    async realpath(p) { return p; }, async mkdir() {}, async readFile(p) { const data = journalFiles.get(p); if (!data) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return data; }, async writeFile(p, data) { journalFiles.set(p, Buffer.from(data)); }, async removeFile(p) { journalFiles.delete(p); },
  };
  const remote = { files: new Map(remoteFiles.map((f) => [f.relativePath, f])), uploads: [], downloads: [],
    async listFiles() { return [...this.files.values()]; },
    async uploadFile(remotePath, localPath, size, mtimeMs) { this.uploads.push(remotePath); },
    async downloadFile(remotePath, localPath, mtimeMs, size) { this.downloads.push(remotePath); },
    async deleteFile() {}, async deletePrefix() { return true; },
  };
  const manager = new LocalFolderSyncManager({ store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'], fsAdapter, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 3, retryBaseMs: 60000, retryMaxMs: 60000 });
  return { manager, root, remote, store, fsAdapter, journalFiles, files };
}

function httpError(statusCode) { return Object.assign(new Error(`DriveServer respondeu ${statusCode}`), { statusCode, retryAfterMs: 10 }); }

test('HTTP 500 em um upload não aborta os demais arquivos da mesma raiz', async () => {
  const { manager, root, remote, journalFiles } = setup('backup', { 'a.txt': { size: 5, mtimeMs: 1000 }, 'b.txt': { size: 6, mtimeMs: 1000 }, 'c.txt': { size: 7, mtimeMs: 1000 } });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => { if (remotePath.endsWith('/a.txt')) throw httpError(500); remote.uploads.push(remotePath); const relativePath = remotePath.split('/').at(-1); remote.files.set(relativePath, { relativePath, size, mtimeMs }); };
  await manager.syncRoot(root.id);
  assert.equal(remote.uploads.length, 2);
  assert.ok(remote.uploads.some((p) => p.endsWith('/b.txt')));
  assert.ok(remote.uploads.some((p) => p.endsWith('/c.txt')));
  assert.equal(manager.listRoots()[0].state, 'idle');
  const snapshot = JSON.parse(journalFiles.values().next().value.toString('utf8'));
  assert.equal(Object.keys(snapshot.retries).length, 1);
  assert.equal(snapshot.retries['a.txt'].attempts, 1);
});

test('retry HTTP 500 sobrevive ao reinício e retoma o arquivo pendente sem reenvios duplicados', async () => {
  const { manager, root, remote, store, fsAdapter } = setup('backup', { 'a.txt': { size: 5, mtimeMs: 1000 }, 'b.txt': { size: 6, mtimeMs: 1000 } });
  let failed = false;
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    if (remotePath.endsWith('/a.txt') && !failed) { failed = true; throw httpError(500); }
    remote.uploads.push(remotePath);
    const relativePath = remotePath.split('/').at(-1);
    remote.files.set(relativePath, { relativePath, size, mtimeMs });
  };
  await manager.syncRoot(root.id);
  assert.equal(remote.uploads.length, 1);
  const restarted = new LocalFolderSyncManager({ store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'], fsAdapter, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 3, retryBaseMs: 60000, retryMaxMs: 60000, now: () => Date.now() + 120000 });
  await restarted.syncRoot(root.id);
  assert.equal(remote.uploads.length, 2);
  assert.ok(remote.uploads.some((p) => p.endsWith('/a.txt')));
  assert.ok(remote.uploads.some((p) => p.endsWith('/b.txt')));
});

test('erro permanente de um arquivo fica pendente sem abortar os irmãos e volta a tentar após alteração', async () => {
  const { manager, root, remote, journalFiles, files } = setup('backup', { 'a.txt': { size: 5, mtimeMs: 1000 }, 'b.txt': { size: 6, mtimeMs: 1000 } });
  let rejectFirst = true;
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    if (remotePath.endsWith('/a.txt') && rejectFirst) throw httpError(413);
    remote.uploads.push(remotePath);
    const relativePath = remotePath.split('/').at(-1);
    remote.files.set(relativePath, { relativePath, size, mtimeMs });
  };
  await manager.syncRoot(root.id);
  assert.ok(remote.uploads.some((p) => p.endsWith('/b.txt')));
  const snapshot = JSON.parse(journalFiles.values().next().value.toString('utf8'));
  assert.equal(snapshot.retries['a.txt'].kind, 'permanent');
  assert.match(snapshot.retries['a.txt'].reason, /413/);
  const local = files.get('d:\\data\\a.txt');
  local.size = 9;
  local.mtimeMs = 2000;
  rejectFirst = false;
  await manager.syncRoot(root.id);
  assert.ok(remote.uploads.some((p) => p.endsWith('/a.txt')));
});

test('ECONNRESET em um upload é transitório e não aborta os arquivos seguintes', async () => {
  const { manager, root, remote } = setup('backup', { 'a.txt': { size: 5, mtimeMs: 1000 }, 'b.txt': { size: 6, mtimeMs: 1000 } });
  remote.uploadFile = async (remotePath) => {
    if (remotePath.endsWith('/a.txt')) throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    remote.uploads.push(remotePath);
  };
  await manager.syncRoot(root.id);
  assert.equal(remote.uploads.length, 1);
  assert.ok(remote.uploads[0].endsWith('/b.txt'));
  assert.equal(manager.listRoots()[0].state, 'idle');
});

test('HTTP 500 em um download não impede os downloads seguintes', async () => {
  const { manager, root, remote } = setup('mirror', {}, [
    { relativePath: 'a.txt', size: 5, mtimeMs: 2000 },
    { relativePath: 'b.txt', size: 6, mtimeMs: 2000 },
    { relativePath: 'c.txt', size: 7, mtimeMs: 2000 },
  ]);
  remote.downloadFile = async (remotePath) => { if (remotePath.endsWith('/a.txt')) throw httpError(500); remote.downloads.push(remotePath); };
  await manager.syncRoot(root.id);
  assert.equal(remote.downloads.length, 2);
  assert.ok(remote.downloads.some((p) => p.endsWith('/b.txt')));
  assert.ok(remote.downloads.some((p) => p.endsWith('/c.txt')));
  assert.equal(manager.listRoots()[0].state, 'idle');
});

test('HTTP 413 em um download fica pendente e nao impede os downloads seguintes', async () => {
  const { manager, root, remote, journalFiles } = setup('mirror', {}, [
    { relativePath: 'a.txt', size: 5, mtimeMs: 2000 },
    { relativePath: 'b.txt', size: 6, mtimeMs: 2000 },
  ]);
  remote.downloadFile = async (remotePath) => {
    if (remotePath.endsWith('/a.txt')) throw httpError(413);
    remote.downloads.push(remotePath);
  };
  await manager.syncRoot(root.id);
  assert.equal(remote.downloads.length, 1);
  assert.ok(remote.downloads[0].endsWith('/b.txt'));
  const snapshot = JSON.parse(journalFiles.values().next().value.toString('utf8'));
  assert.equal(snapshot.retries['a.txt'].kind, 'permanent');
  assert.match(snapshot.retries['a.txt'].reason, /413/);
  assert.equal(manager.listRoots()[0].state, 'idle');
});

test('journal local corrompido bloqueia sincronizacao e preserva os bytes originais', async () => {
  const { manager, root, remote, journalFiles } = setup('backup', { 'a.txt': { size: 5, mtimeMs: 1000 } });
  const journalPath = manager._journalFilePath(root.id);
  const corrupt = Buffer.from('{ json invalido e estado que deve ser preservado');
  journalFiles.set(journalPath, corrupt);
  await manager.syncRoot(root.id);
  assert.equal(remote.uploads.length, 0);
  assert.equal(manager.listRoots()[0].state, 'error');
  assert.match(manager.listRoots()[0].error, /Journal de sincroniza..o local inv.lido/);
  assert.deepEqual(journalFiles.get(journalPath), corrupt);
});
