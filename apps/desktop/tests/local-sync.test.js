'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const http = require('node:http');
const {
  createExcludePolicy,
  isLockedFileError,
  isSameOrSubpath,
  pathsOverlap,
} = require('../src/local-sync/exclude-policy');
const {
  LocalRootStore,
  isValidComputersRemotePrefix,
  normalizeStoredLocalRoots,
  validateAndNormalizeLocalPath,
} = require('../src/local-sync/folder-store');
const { parseDriveListJson } = require('../src/local-sync/drive-enumerator');
const { LocalFolderSyncManager } = require('../src/local-sync/manager');
const { WebDavLocalSyncRemoteClient } = require('../src/local-sync/remote-client');
const {
  handleAddLocalRoot,
  handlePreviewLocalRoot,
  handleRemoveLocalRoot,
  handleSetLocalRootPaused,
  handleUpdateLocalRootMode,
} = require('../src/main/ipc/local-sync-actions');

function createFakeFs(initialDirs = [], initialFiles = {}) {
  const dirs = new Set(initialDirs.map((dir) => path.normalize(dir).toLowerCase()));
  const files = new Map();
  const symlinks = new Set();
  for (const [filePath, info] of Object.entries(initialFiles)) {
    const key = path.normalize(filePath).toLowerCase();
    files.set(key, {
      originalPath: filePath,
      size: info.size ?? 10,
      mtimeMs: info.mtimeMs ?? 1000,
      content: info.content ?? Buffer.from('hello'),
    });
    if (info.symlink) symlinks.add(key);
  }
  const dirNames = (dir) => {
    const normDir = path.normalize(dir).toLowerCase();
    const prefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`;
    const children = new Map();
    for (const file of files.values()) {
      const lower = path.normalize(file.originalPath).toLowerCase();
      if (!lower.startsWith(prefix)) continue;
      const rest = file.originalPath.slice(prefix.length);
      const parts = rest.split(path.sep);
      if (parts.length === 1) {
        children.set(parts[0], {
          name: parts[0],
          isDirectory: false,
          isFile: true,
          isSymbolicLink: symlinks.has(lower),
        });
        continue;
      }
      if (!children.has(parts[0])) {
        const subKey = `${prefix}${parts[0].toLowerCase()}`;
        children.set(parts[0], {
          name: parts[0],
          isDirectory: true,
          isFile: false,
          isSymbolicLink: symlinks.has(subKey),
        });
      }
    }
    return [...children.values()];
  };
  return {
    dirs,
    files,
    symlinks,
    async exists(targetPath) {
      const key = path.normalize(targetPath).toLowerCase();
      return dirs.has(key) || files.has(key);
    },
    async lstat(targetPath) {
      const key = path.normalize(targetPath).toLowerCase();
      if (dirs.has(key)) {
        return { isDirectory: true, isFile: false, isSymbolicLink: symlinks.has(key), size: 0, mtimeMs: 0 };
      }
      const file = files.get(key);
      if (!file) {
        const err = new Error(`ENOENT: ${targetPath}`);
        err.code = 'ENOENT';
        throw err;
      }
      return {
        isDirectory: false,
        isFile: true,
        isSymbolicLink: symlinks.has(key),
        size: file.size,
        mtimeMs: file.mtimeMs,
      };
    },
    async readdir(targetPath) {
      const key = path.normalize(targetPath).toLowerCase();
      if (!dirs.has(key)) {
        const err = new Error(`ENOENT: ${targetPath}`);
        err.code = 'ENOENT';
        throw err;
      }
      return dirNames(targetPath);
    },
    async mkdir(targetPath) {
      dirs.add(path.normalize(targetPath).toLowerCase());
    },
    async readFile(targetPath) {
      const file = files.get(path.normalize(targetPath).toLowerCase());
      if (!file) {
        const err = new Error(`ENOENT: ${targetPath}`);
        err.code = 'ENOENT';
        throw err;
      }
      return file.content;
    },
    async writeFile(targetPath, data) {
      const key = path.normalize(targetPath).toLowerCase();
      files.set(key, { originalPath: targetPath, size: data.length, mtimeMs: Date.now(), content: Buffer.from(data) });
    },
    async removeFile(targetPath) {
      files.delete(path.normalize(targetPath).toLowerCase());
    },
  };
}

function createFakeRemote(initialFiles = []) {
  const files = new Map(initialFiles.map((file) => [file.relativePath, { ...file }]));
  const uploads = [];
  const downloads = [];
  const deletes = [];
  const deletedPrefixes = [];
  let uploadError = null;
  return {
    files,
    uploads,
    downloads,
    deletes,
    deletedPrefixes,
    setUploadError(err) { uploadError = err; },
    async listFiles() {
      return [...files.values()];
    },
    async uploadFile(remotePath, localPath, size, mtimeMs) {
      if (uploadError) throw uploadError;
      uploads.push({ remotePath, localPath, size, mtimeMs });
      const rel = remotePath.split('/').slice(4).join('/');
      files.set(rel, { relativePath: rel, size, mtimeMs });
    },
    async downloadFile(remotePath, localPath, mtimeMs) {
      downloads.push({ remotePath, localPath, mtimeMs });
    },
    async deleteFile(remotePath) {
      deletes.push(remotePath);
      const rel = remotePath.split('/').slice(4).join('/');
      files.delete(rel);
    },
    async deletePrefix(remotePrefix) {
      deletedPrefixes.push(remotePrefix);
      files.clear();
      return true;
    },
  };
}

function createStore(initial = [], protectedRoots = ['C:\\Users\\test\\AppData\\TeleVault', 'C:\\Users\\test\\TeleVault']) {
  let roots = [...initial];
  const store = new LocalRootStore({
    getRoots: () => roots,
    saveRoots: (next) => { roots = next; },
    getProtectedRoots: () => protectedRoots,
    hostname: 'DESKTOP-01',
    systemDrive: 'C:',
    now: () => 1700000000000,
  });
  return { store, getRoots: () => roots };
}

test('exclude policy excludes system entries, protected roots, noise and custom rules', () => {
  const policy = createExcludePolicy({
    isDrive: true,
    isSystemDrive: true,
    protectedRoots: ['C:\\Users\\me\\TeleVault', 'C:\\Users\\me\\AppData\\TeleVault'],
    customExclusions: ['node_modules', '*.bak'],
  });
  assert.equal(policy.isExcluded('C:\\$Recycle.Bin\\S-1-5\\foo', '$Recycle.Bin/S-1-5/foo'), true);
  assert.equal(policy.isExcluded('C:\\System Volume Information\\x', 'System Volume Information/x'), true);
  assert.equal(policy.isExcluded('C:\\pagefile.sys', 'pagefile.sys'), true);
  assert.equal(policy.isExcluded('C:\\hiberfil.sys', 'hiberfil.sys'), true);
  assert.equal(policy.isExcluded('C:\\swapfile.sys', 'swapfile.sys'), true);
  assert.equal(policy.isExcluded('C:\\DumpStack.log.tmp', 'DumpStack.log.tmp'), true);
  assert.equal(policy.isExcluded('C:\\Users\\me\\TeleVault\\secret.txt', 'Users/me/TeleVault/secret.txt'), true);
  assert.equal(policy.isExcluded('C:\\Users\\me\\AppData\\TeleVault\\config.json', 'Users/me/AppData/TeleVault/config.json'), true);
  assert.equal(policy.isExcluded('C:\\Work\\app\\node_modules\\pkg\\index.js', 'Work/app/node_modules/pkg/index.js'), true);
  assert.equal(policy.isExcluded('C:\\Work\\report.docx', 'Work/report.docx'), false);
});

test('exclude policy ignores common .gitignore directories only when ignoreDevArtifacts is enabled', () => {
  const defaultPolicy = createExcludePolicy({
    isDrive: false,
    isSystemDrive: false,
    protectedRoots: [],
  });
  assert.equal(defaultPolicy.isExcluded('C:\\Repo\\node_modules\\pkg\\index.js', 'node_modules/pkg/index.js'), false);
  assert.equal(defaultPolicy.isExcluded('C:\\Repo\\.git\\HEAD', '.git/HEAD'), false);
  assert.ok(!defaultPolicy.rules.includes('node_modules'));

  const policy = createExcludePolicy({
    isDrive: false,
    isSystemDrive: false,
    protectedRoots: [],
    ignoreDevArtifacts: true,
  });
  const ignoredPaths = [
    'C:\\Repo\\.git\\HEAD',
    'C:\\Repo\\node_modules\\pkg\\index.js',
    'C:\\Repo\\.venv\\Lib\\site.py',
    'C:\\Repo\\venv\\Scripts\\python.exe',
    'C:\\Repo\\__pycache__\\mod.pyc',
    'C:\\Repo\\.pytest_cache\\v\\cache',
    'C:\\Repo\\.mypy_cache\\3.12\\a.json',
    'C:\\Repo\\dist\\bundle.js',
    'C:\\Repo\\build\\output.bin',
    'C:\\Repo\\out\\index.js',
    'C:\\Repo\\target\\release\\app.exe',
    'C:\\Repo\\.next\\server\\page.js',
    'C:\\Repo\\.nuxt\\app.mjs',
    'C:\\Repo\\.turbo\\cache.json',
    'C:\\Repo\\.cache\\data',
    'C:\\Repo\\coverage\\lcov.info',
    'C:\\Repo\\.gradle\\caches\\x',
    'C:\\Repo\\bin\\Debug\\app.dll',
    'C:\\Repo\\obj\\project.assets.json',
    'C:\\Repo\\.idea\\workspace.xml',
    'C:\\Repo\\.vscode\\settings.json',
  ];
  for (const abs of ignoredPaths) {
    const rel = abs.replace('C:\\Repo\\', '').replace(/\\/g, '/');
    assert.equal(policy.isExcluded(abs, rel), true, `Expected ${rel} to be excluded when ignoreDevArtifacts is true`);
  }
  assert.equal(policy.isExcluded('C:\\Repo\\src\\index.ts', 'src/index.ts'), false);
  assert.equal(policy.isExcluded('C:\\Repo\\README.md', 'README.md'), false);
  assert.ok(policy.rules.includes('node_modules'));
  assert.ok(policy.rules.includes('.git'));
});

test('locked file error detection covers EBUSY, EPERM, SHARING_VIOLATION and 0x80070020', () => {
  assert.equal(isLockedFileError(Object.assign(new Error('busy'), { code: 'EBUSY' })), true);
  assert.equal(isLockedFileError(Object.assign(new Error('perm'), { code: 'EPERM' })), true);
  assert.equal(isLockedFileError(new Error('ERROR_SHARING_VIOLATION 0x80070020')), true);
  assert.equal(isLockedFileError(Object.assign(new Error('missing'), { code: 'ENOENT' })), false);
});

test('path validation rejects empty, control chars, UNC, ADS, traversal, bare drive and >4096', () => {
  assert.throws(() => validateAndNormalizeLocalPath(''));
  assert.throws(() => validateAndNormalizeLocalPath('D:\\foo\0bar'));
  assert.throws(() => validateAndNormalizeLocalPath('D:\\foo\x07bar'));
  assert.throws(() => validateAndNormalizeLocalPath('\\\\server\\share\\folder'));
  assert.throws(() => validateAndNormalizeLocalPath('D:\\file.txt:stream'));
  assert.throws(() => validateAndNormalizeLocalPath('D:\\folder\\..\\secret'));
  if (process.platform === 'win32') {
    assert.throws(() => validateAndNormalizeLocalPath('c:'));
  }
  assert.throws(() => validateAndNormalizeLocalPath(`D:\\${'a'.repeat(4097)}`));
  assert.equal(validateAndNormalizeLocalPath('d:/fotos/'), 'D:\\fotos');
  assert.equal(validateAndNormalizeLocalPath('c:\\'), 'C:\\');
});

test('overlap detection is case-insensitive and respects segment boundaries', () => {
  assert.equal(isSameOrSubpath('D:\\Fotos', 'd:\\fotos\\2025'), true);
  assert.equal(isSameOrSubpath('D:\\Fotos', 'D:\\Fotos2'), false);
  assert.equal(pathsOverlap('D:\\', 'D:\\Fotos'), true);
  assert.equal(pathsOverlap('D:\\Fotos', 'D:\\'), true);
  assert.equal(pathsOverlap('D:\\Fotos', 'D:\\Fotos2'), false);
});

test('LocalRootStore blocks overlap and builds /Computadores/<host>/<name> prefix', () => {
  const { store } = createStore();
  const preview = store.preview({ localPath: 'D:\\', mode: 'backup' });
  assert.equal(preview.isDrive, true);
  assert.equal(preview.isSystemDrive, false);
  assert.equal(isValidComputersRemotePrefix(preview.remotePath), true);
  assert.match(preview.remotePath, /^\/Computadores\/DESKTOP-01\//);

  store.add({ localPath: 'D:\\', mode: 'backup' });
  assert.throws(() => store.add({ localPath: 'D:\\Fotos', mode: 'backup' }), /sobrep/);

  const nestedPreview = store.preview({ localPath: 'd:\\fotos', mode: 'mirror' });
  assert.equal(nestedPreview.overlapWith, 'D:\\');
  assert.equal(isValidComputersRemotePrefix('/OutrasPastas/foo/bar'), false);
});

test('parseDriveListJson handles single object and arrays', () => {
  const single = parseDriveListJson('{"DeviceID":"C:","VolumeName":"Sistema","Size":1000,"FreeSpace":400,"DriveType":3}', 'C:');
  assert.equal(single.length, 1);
  assert.equal(single[0].isSystemDrive, true);
  assert.equal(single[0].driveType, 'fixed');

  const multi = parseDriveListJson('[{"DeviceID":"E:","VolumeName":"USB","Size":500,"FreeSpace":100,"DriveType":2},{"DeviceID":"D:","VolumeName":"Data","Size":2000,"FreeSpace":800,"DriveType":3}]', 'C:');
  assert.deepEqual(multi.map((drive) => drive.letter), ['D', 'E']);
  assert.equal(multi[1].driveType, 'removable');
});

test('manager backup mode uploads local files and never deletes remote or overwrites local', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Docs', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\Docs'], {
    'D:\\Docs\\a.txt': { size: 5, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([
    { relativePath: 'deleted-locally.txt', size: 10, mtimeMs: 2000 },
    { relativePath: 'remote-only.txt', size: 20, mtimeMs: 3000 },
  ]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\Users\\test\\AppData\\TeleVault',
    getProtectedRoots: () => ['C:\\Users\\test\\AppData\\TeleVault'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.uploads.length, 1);
  assert.equal(remote.deletes.length, 0);
  assert.equal(remote.downloads.length, 0);
  const status = manager.listRoots()[0];
  assert.equal(status.state, 'idle');
  assert.equal(status.pendingCount, 0);
});

test('manager uploads local files concurrently up to configured transfer limit', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Parallel', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\Parallel'], {
    'D:\\Parallel\\a.txt': { size: 5, mtimeMs: 1000 },
    'D:\\Parallel\\b.txt': { size: 6, mtimeMs: 1000 },
    'D:\\Parallel\\c.txt': { size: 7, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
    getMaxConcurrent: () => 2,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(started.length, 2, 'two uploads should enter the remote client before either completes');
  assert.equal(maximumActive, 2);
  releaseUploads();
  await syncing;
  assert.equal(maximumActive, 2);
  assert.equal(remote.uploads.length, 3);
  assert.deepEqual(started.sort(), [
    'D:\\Parallel\\a.txt',
    'D:\\Parallel\\b.txt',
    'D:\\Parallel\\c.txt',
  ]);
});

test('manager shares the configured upload ceiling across independent local roots', async () => {
  const { store } = createStore();
  const first = store.add({ localPath: 'D:\\One', mode: 'backup' });
  const second = store.add({ localPath: 'E:\\Two', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\One', 'E:\\Two'], {
    'D:\\One\\a.txt': { size: 5, mtimeMs: 1000 },
    'D:\\One\\b.txt': { size: 6, mtimeMs: 1000 },
    'E:\\Two\\c.txt': { size: 7, mtimeMs: 1000 },
    'E:\\Two\\d.txt': { size: 8, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
    getMaxConcurrent: () => 2,
  });

  const syncing = Promise.all([manager.syncRoot(first.id), manager.syncRoot(second.id)]);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(started.length, 2, 'independent roots must share, not multiply, the global upload budget');
  assert.equal(maximumActive, 2);
  releaseUploads();
  await syncing;
  assert.equal(maximumActive, 2);
  assert.equal(remote.uploads.length, 4);
});

test('manager keeps one active upload when the configured transfer limit is one', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Serial', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\Serial'], {
    'D:\\Serial\\a.txt': { size: 5, mtimeMs: 1000 },
    'D:\\Serial\\b.txt': { size: 6, mtimeMs: 1000 },
    'D:\\Serial\\c.txt': { size: 7, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 1,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(started.length, 1);
  assert.equal(maximumActive, 1);
  releaseUploads();
  await syncing;
  assert.equal(remote.uploads.length, 3);
});

test('manager uses all four configured upload slots within one root', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Four', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 6 }, (_unused, index) => [
    'D:\\Four\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\Four'], files);
  const remote = createFakeRemote([]);
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 4,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 4);
  assert.equal(maximumActive, 4);
  releaseUploads();
  await syncing;
  assert.equal(remote.uploads.length, 6);
});

test('manager shares a limit of one across multiple roots', async () => {
  const { store } = createStore();
  const first = store.add({ localPath: 'D:\\GlobalOne', mode: 'backup' });
  const second = store.add({ localPath: 'E:\\GlobalTwo', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\GlobalOne', 'E:\\GlobalTwo'], {
    'D:\\GlobalOne\\a.txt': { size: 5, mtimeMs: 1000 },
    'D:\\GlobalOne\\b.txt': { size: 6, mtimeMs: 1000 },
    'E:\\GlobalTwo\\c.txt': { size: 7, mtimeMs: 1000 },
    'E:\\GlobalTwo\\d.txt': { size: 8, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 1,
  });

  const syncing = Promise.all([manager.syncRoot(first.id), manager.syncRoot(second.id)]);
  const deadline = Date.now() + 1000;
  while (started.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(started.length, 1);
  assert.equal(maximumActive, 1);
  releaseUploads();
  await syncing;
  assert.equal(remote.uploads.length, 4);
});

test('manager expands an active root worker pool when the transfer limit increases', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Dynamic', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 5 }, (_unused, index) => [
    'D:\\Dynamic\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\Dynamic'], files);
  const remote = createFakeRemote([]);
  let limit = 1;
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => limit,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 1);
  limit = 3;
  assert.equal(typeof manager.notifyConcurrencyChange, 'function');
  manager.notifyConcurrencyChange();
  const expandedDeadline = Date.now() + 1000;
  while (started.length < 3 && Date.now() < expandedDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 3);
  assert.equal(maximumActive, 3);
  releaseUploads();
  await syncing;
  assert.equal(remote.uploads.length, 5);
});

test('manager drains active uploads and stops dispatching after a fatal upload failure', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Failure', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 4 }, (_unused, index) => [
    'D:\\Failure\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\Failure'], files);
  const remote = createFakeRemote([]);
  const started = [];
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    started.push(localPath);
    if (started.length === 1) throw new Error('falha fatal controlada');
    await secondGate;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 2,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 2);
  releaseSecond();
  await syncing;
  assert.equal(started.length, 2);
  assert.equal(remote.uploads.length, 1);
  assert.equal(manager.listRoots()[0].state, 'error');
});

test('manager cancels queued uploads when a root is paused', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Paused', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 4 }, (_unused, index) => [
    'D:\\Paused\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\Paused'], files);
  const remote = createFakeRemote([]);
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    started.push(localPath);
    await gate;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 2,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 2);
  manager.setPaused({ id: root.id, paused: true });
  releaseUploads();
  await syncing;
  assert.equal(started.length, 2);
  assert.equal(manager.listRoots()[0].state, 'paused');
});

test('manager stop drains active uploads without dispatching queued files', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Stopping', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 4 }, (_unused, index) => [
    'D:\\Stopping\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\Stopping'], files);
  const remote = createFakeRemote([]);
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    started.push(localPath);
    await gate;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 2,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 2);
  const stopping = manager.stop();
  releaseUploads();
  await Promise.all([syncing, stopping]);
  assert.equal(started.length, 2);
});

test('manager keeps FIFO fairness between roots sharing upload slots', async () => {
  const { store } = createStore();
  const first = store.add({ localPath: 'D:\\FairOne', mode: 'backup' });
  const second = store.add({ localPath: 'E:\\FairTwo', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\FairOne', 'E:\\FairTwo'], {
    'D:\\FairOne\\a.txt': { size: 5, mtimeMs: 1000 },
    'D:\\FairOne\\b.txt': { size: 6, mtimeMs: 1000 },
    'D:\\FairOne\\c.txt': { size: 7, mtimeMs: 1000 },
    'E:\\FairTwo\\other.txt': { size: 8, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  const listedRoots = [];
  const baseListFiles = remote.listFiles.bind(remote);
  remote.listFiles = async (remotePath) => {
    listedRoots.push(remotePath);
    return baseListFiles(remotePath);
  };
  const started = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    started.push(localPath);
    if (started.length === 1) await firstGate;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 1,
  });

  const firstSync = manager.syncRoot(first.id);
  const firstDeadline = Date.now() + 1000;
  while (started.length < 1 && Date.now() < firstDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  const secondSync = manager.syncRoot(second.id);
  const secondDeadline = Date.now() + 1000;
  while (!listedRoots.includes(second.remotePath) && Date.now() < secondDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(listedRoots.includes(second.remotePath), true);
  releaseFirst();
  const fairnessDeadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < fairnessDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started[1], 'E:\\FairTwo\\other.txt');
  await Promise.all([firstSync, secondSync]);
});

test('manager retries a locked file without blocking healthy files in the same batch', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\MixedLocks', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\MixedLocks'], {
    'D:\\MixedLocks\\busy.db': { size: 5, mtimeMs: 1000 },
    'D:\\MixedLocks\\healthy.txt': { size: 6, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    if (localPath.endsWith('busy.db')) {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }),
    getMaxConcurrent: () => 2, retryBaseMs: 60_000, retryMaxMs: 60_000,
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.uploads.length, 1);
  assert.equal(remote.uploads[0].localPath, 'D:\\MixedLocks\\healthy.txt');
  assert.equal(manager.listRoots()[0].pendingCount, 1);
  assert.equal(manager.listRoots()[0].state, 'idle');
  await manager.stop();
});

test('manager reduces active batch dispatch when the transfer limit decreases', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\DynamicDown', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 5 }, (_unused, index) => [
    'D:\\DynamicDown\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\DynamicDown'], files);
  const remote = createFakeRemote([]);
  const releases = Array.from({ length: 5 }, () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  });
  let active = 0;
  let maximumActive = 0;
  const started = [];
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    const index = Number(localPath.split('\\').pop().replace('.txt', ''));
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await releases[index].promise;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  let limit = 3;
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => limit,
  });

  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 3);
  limit = 1;
  manager.notifyConcurrencyChange();
  releases[0].resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started.length, 3, 'lowering the ceiling must not dispatch while an existing upload occupies the new budget');
  releases[1].resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started.length, 3);
  releases[2].resolve();
  const fourthDeadline = Date.now() + 1000;
  while (started.length < 4 && Date.now() < fourthDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 4);
  assert.equal(active, 1);
  releases[3].resolve();
  const fifthDeadline = Date.now() + 1000;
  while (started.length < 5 && Date.now() < fifthDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 5);
  assert.equal(active, 1);
  releases[4].resolve();
  await syncing;
  assert.equal(remote.uploads.length, 5);
  assert.equal(maximumActive, 3, 'only uploads already in flight may remain above the reduced ceiling');
});

test('manager removal cancels queued uploads without releasing active upload slots early', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Removing', mode: 'backup' });
  const files = Object.fromEntries(Array.from({ length: 4 }, (_unused, index) => [
    'D:\\Removing\\' + index + '.txt', { size: index + 1, mtimeMs: 1000 },
  ]));
  const fakeFs = createFakeFs(['D:\\Removing', 'C:\\data\\local-sync'], files);
  const remote = createFakeRemote([]);
  const started = [];
  let active = 0;
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  remote.deletePrefix = async () => {
    assert.equal(active, 0, 'remote prefix deletion must wait for active uploads to drain');
    return true;
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 2,
  });

  manager.start();
  const syncing = manager.syncRoot(root.id);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 2);
  const removing = manager.removeRoot({ id: root.id, deleteRemote: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(started.length, 2, 'removal must wait for active uploads without dispatching queued files');
  releaseUploads();
  const [, removed] = await Promise.all([syncing, removing]);
  assert.equal(removed.deletedRemote, true);
  assert.equal(started.length, 2);
  assert.equal(store.list().length, 0);
});

test('IPC-added custom local roots use the shared concurrent upload manager', async () => {
  const { store } = createStore();
  const fakeFs = createFakeFs(['D:\\IpcCustom', 'E:\\IpcExternal'], {
    'D:\\IpcCustom\\one.txt': { size: 5, mtimeMs: 1000 },
    'D:\\IpcCustom\\two.txt': { size: 6, mtimeMs: 1000 },
    'E:\\IpcExternal\\three.txt': { size: 7, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  let active = 0;
  let maximumActive = 0;
  const started = [];
  let releaseUploads;
  const gate = new Promise((resolve) => { releaseUploads = resolve; });
  remote.uploadFile = async (remotePath, localPath, size, mtimeMs) => {
    active++;
    maximumActive = Math.max(maximumActive, active);
    started.push(localPath);
    await gate;
    active--;
    remote.uploads.push({ remotePath, localPath, size, mtimeMs });
  };
  const manager = new LocalFolderSyncManager({
    store, remote, dataDir: 'C:\\data', getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs, watchFactory: () => ({ close() {} }), getMaxConcurrent: () => 2,
  });
  const context = { engine: { localSync: manager } };
  const customRoot = await handleAddLocalRoot(context, { localPath: 'D:\\IpcCustom', mode: 'backup' });
  const externalRoot = await handleAddLocalRoot(context, { localPath: 'E:\\IpcExternal', mode: 'backup' });

  const syncing = Promise.all([manager.syncRoot(customRoot.id), manager.syncRoot(externalRoot.id)]);
  const deadline = Date.now() + 1000;
  while (started.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(started.length, 2, 'IPC-added custom roots must dispatch concurrently');
  assert.equal(maximumActive, 2);
  releaseUploads();
  await syncing;
  assert.equal(remote.uploads.length, 3);
});

test('manager mirror mode propagates single delete and downloads newer remote file', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Mirror', mode: 'mirror' });
  const fakeFs = createFakeFs(['D:\\Mirror', 'C:\\data\\local-sync'], {
    'D:\\Mirror\\keep.txt': { size: 5, mtimeMs: 1000 },
    [`C:\\data\\local-sync\\${root.id}.journal.json`]: {
      content: Buffer.from(JSON.stringify({
        entries: {
          'keep.txt': { relativePath: 'keep.txt', size: 5, mtimeMs: 1000 },
          'gone.txt': { relativePath: 'gone.txt', size: 5, mtimeMs: 1000 },
        },
      })),
    },
  });
  const remote = createFakeRemote([
    { relativePath: 'keep.txt', size: 5, mtimeMs: 1000 },
    { relativePath: 'gone.txt', size: 5, mtimeMs: 1000 },
    { relativePath: 'new-from-cloud.txt', size: 12, mtimeMs: 5000 },
  ]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.deletes.length, 1);
  assert.match(remote.deletes[0], /\/gone\.txt$/);
  assert.equal(remote.downloads.length, 1);
  assert.match(remote.downloads[0].remotePath, /\/new-from-cloud\.txt$/);
});

test('manager mirror circuit-breaker blocks mass local deletion', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Mass', mode: 'mirror' });
  const journalEntries = {};
  const remoteFiles = [];
  for (let index = 0; index < 6; index++) {
    const name = `f${index}.txt`;
    journalEntries[name] = { relativePath: name, size: 10, mtimeMs: 1000 };
    remoteFiles.push({ relativePath: name, size: 10, mtimeMs: 1000 });
  }
  const fakeFs = createFakeFs(['D:\\Mass', 'C:\\data\\local-sync'], {
    'D:\\Mass\\f0.txt': { size: 10, mtimeMs: 1000 },
    [`C:\\data\\local-sync\\${root.id}.journal.json`]: {
      content: Buffer.from(JSON.stringify({ entries: journalEntries })),
    },
  });
  const remote = createFakeRemote(remoteFiles);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.deletes.length, 0);
  const status = manager.listRoots()[0];
  assert.equal(status.state, 'error');
  assert.match(status.error, /Circuit-breaker/);
});

test('disconnected drive sets state disconnected and never deletes remote files', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'E:\\USB', mode: 'mirror' });
  const fakeFs = createFakeFs(['C:\\data\\local-sync'], {
    [`C:\\data\\local-sync\\${root.id}.journal.json`]: {
      content: Buffer.from(JSON.stringify({
        entries: { 'important.txt': { relativePath: 'important.txt', size: 100, mtimeMs: 1000 } },
      })),
    },
  });
  const remote = createFakeRemote([{ relativePath: 'important.txt', size: 100, mtimeMs: 1000 }]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.deletes.length, 0);
  assert.equal(manager.listRoots()[0].state, 'disconnected');
});

test('locked file upload schedules retry instead of crashing root', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Locked', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\Locked'], {
    'D:\\Locked\\busy.db': { size: 42, mtimeMs: 1000 },
  });
  const remote = createFakeRemote([]);
  remote.setUploadError(Object.assign(new Error('EBUSY 0x80070020'), { code: 'EBUSY' }));
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
    retryBaseMs: 60_000,
    retryMaxMs: 60_000,
  });

  await manager.syncRoot(root.id);
  const status = manager.listRoots()[0];
  assert.equal(status.state, 'idle');
  assert.equal(status.pendingCount, 1);
  await manager.stop();
});

test('removeLocalRoot honors deleteRemote false vs true', async () => {
  const { store } = createStore();
  const first = store.add({ localPath: 'D:\\Keep', mode: 'backup' });
  const second = store.add({ localPath: 'D:\\Delete', mode: 'backup' });
  const fakeFs = createFakeFs(['C:\\data\\local-sync']);
  const remote = createFakeRemote([]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  const keepResult = await manager.removeRoot({ id: first.id, deleteRemote: false });
  assert.deepEqual(keepResult, { removed: true, deletedRemote: false });
  assert.equal(remote.deletedPrefixes.length, 0);

  const deleteResult = await manager.removeRoot({ id: second.id, deleteRemote: true });
  assert.deepEqual(deleteResult, { removed: true, deletedRemote: true });
  assert.deepEqual(remote.deletedPrefixes, [second.remotePath]);
});

test('IPC handlers validate payloads strictly', async () => {
  const { store } = createStore();
  const manager = new LocalFolderSyncManager({
    store,
    remote: createFakeRemote(),
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: createFakeFs(['C:\\data\\local-sync']),
    watchFactory: () => ({ close() {} }),
  });
  const ctx = { engine: { localSync: manager } };

  await assert.rejects(() => handlePreviewLocalRoot(ctx, { localPath: 'D:\\A', mode: 'invalid' }));
  await assert.rejects(() => handleAddLocalRoot(ctx, { localPath: '', mode: 'backup' }));
  const added = await handleAddLocalRoot(ctx, { localPath: 'D:\\Work', mode: 'backup' });
  const updated = await handleUpdateLocalRootMode(ctx, { id: added.id, mode: 'mirror' });
  assert.equal(updated.mode, 'mirror');
  await assert.rejects(() => handleSetLocalRootPaused(ctx, { id: added.id, paused: 'yes' }));
  const paused = await handleSetLocalRootPaused(ctx, { id: added.id, paused: true });
  assert.equal(paused.paused, true);
  assert.equal(paused.state, 'paused');
  await assert.rejects(() => handleRemoveLocalRoot(ctx, { id: added.id, deleteRemote: 'no' }));
  const removed = await handleRemoveLocalRoot(ctx, { id: added.id, deleteRemote: false });
  assert.deepEqual(removed, { removed: true, deletedRemote: false });
});

test('normalizeStoredLocalRoots drops invalid entries cleanly', () => {
  const normalized = normalizeStoredLocalRoots([
    null,
    { id: '', localPath: 'D:\\', remotePath: '/Computadores/PC/D' },
    { id: 'bad-path', localPath: '\\\\server\\share', remotePath: '/Computadores/PC/Share (bad)' },
    { id: 'bad-remote', localPath: 'D:\\Ok', remotePath: '/Computadores//PC/Docs' },
    { id: 'abc', localPath: 'd:/docs/', remotePath: '/Computadores/PC/Docs (abc)', mode: 'mirror', paused: true, ignoreDevArtifacts: true },
    { id: 'def', localPath: 'd:/plain/', remotePath: '/Computadores/PC/Plain (def)', mode: 'backup', paused: false },
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].localPath, 'D:\\docs');
  assert.equal(normalized[0].mode, 'mirror');
  assert.equal(normalized[0].paused, true);
  assert.equal(normalized[0].ignoreDevArtifacts, true);
  assert.equal(normalized[1].ignoreDevArtifacts, undefined);
});

test('store rejects protected roots (dataDir / syncRootPath) and their subpaths', () => {
  const { store } = createStore();
  assert.throws(() => store.preview({ localPath: 'C:\\Users\\test\\TeleVault', mode: 'backup' }), /protegida|SyncRoot/i);
  assert.throws(() => store.add({ localPath: 'c:\\users\\test\\appdata\\televault\\sub', mode: 'backup' }), /SyncRoot/i);
});

test('isValidComputersRemotePrefix rejects null byte, double slash and whitespace segments', () => {
  assert.equal(isValidComputersRemotePrefix('/Computadores/PC/Docs (1234)'), true);
  assert.equal(isValidComputersRemotePrefix('/Computadores//PC/Docs'), false);
  assert.equal(isValidComputersRemotePrefix('/Computadores/   /Docs'), false);
  assert.equal(isValidComputersRemotePrefix('/Computadores/PC/Docs\0'), false);
  assert.equal(isValidComputersRemotePrefix('/Computadores/PC'), false);
});

test('removeRoot keeps store entry and journal when remote deletePrefix fails', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\KeepOnErr', mode: 'backup' });
  const fakeFs = createFakeFs(['C:\\data\\local-sync'], {
    [`C:\\data\\local-sync\\${root.id}.journal.json`]: {
      content: Buffer.from(JSON.stringify({ entries: {} })),
    },
  });
  const remote = createFakeRemote([]);
  remote.deletePrefix = async () => { throw new Error('remote unavailable'); };
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await assert.rejects(() => manager.removeRoot({ id: root.id, deleteRemote: true }), /remote unavailable/);
  assert.equal(store.list().length, 1);
  assert.equal(await fakeFs.exists(`C:\\data\\local-sync\\${root.id}.journal.json`), true);
});

test('manager skips junction escape via realpath and duplicate dev:ino loops', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Safe', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\Safe', 'D:\\Safe\\escape', 'D:\\Safe\\loop'], {
    'D:\\Safe\\ok.txt': { size: 4, mtimeMs: 1000 },
    'D:\\Safe\\escape\\secret.txt': { size: 9, mtimeMs: 1000 },
    'D:\\Safe\\loop\\inner.txt': { size: 9, mtimeMs: 1000 },
  });
  const baseLstat = fakeFs.lstat.bind(fakeFs);
  fakeFs.lstat = async (targetPath) => {
    const stats = await baseLstat(targetPath);
    if (targetPath.toLowerCase() === 'd:\\safe' || targetPath.toLowerCase() === 'd:\\safe\\loop') {
      return { ...stats, dev: 1, ino: 42 };
    }
    return stats;
  };
  fakeFs.realpath = async (targetPath) => {
    if (targetPath.toLowerCase().includes('\\escape')) return 'C:\\Windows\\System32';
    return targetPath;
  };
  const remote = createFakeRemote([]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.deepEqual(remote.uploads.map((item) => item.localPath), ['D:\\Safe\\ok.txt']);
});

test('mirror download rejects traversal and unsafe remote relative paths', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Dl', mode: 'mirror' });
  const fakeFs = createFakeFs(['D:\\Dl', 'C:\\data\\local-sync']);
  const remote = createFakeRemote([
    { relativePath: '../evil.txt', size: 5, mtimeMs: 9000 },
  ]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.downloads.length, 0);
  assert.equal(manager.listRoots()[0].state, 'error');
});

test('mirror circuit-breaker trips on 100% delete even with fewer than 5 files', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Small', mode: 'mirror' });
  const fakeFs = createFakeFs(['D:\\Small', 'C:\\data\\local-sync'], {
    [`C:\\data\\local-sync\\${root.id}.journal.json`]: {
      content: Buffer.from(JSON.stringify({
        entries: {
          'a.txt': { relativePath: 'a.txt', size: 5, mtimeMs: 1000 },
          'b.txt': { relativePath: 'b.txt', size: 5, mtimeMs: 1000 },
        },
      })),
    },
  });
  const remote = createFakeRemote([
    { relativePath: 'a.txt', size: 5, mtimeMs: 1000 },
    { relativePath: 'b.txt', size: 5, mtimeMs: 1000 },
  ]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.deletes.length, 0);
  assert.equal(manager.listRoots()[0].state, 'error');
});

test('mirror comparison is case-insensitive and preserves original case', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Case', mode: 'mirror' });
  const fakeFs = createFakeFs(['D:\\Case', 'C:\\data\\local-sync'], {
    'D:\\Case\\Keep.TXT': { size: 5, mtimeMs: 1000 },
    [`C:\\data\\local-sync\\${root.id}.journal.json`]: {
      content: Buffer.from(JSON.stringify({
        entries: {
          'keep.txt': { relativePath: 'keep.txt', size: 5, mtimeMs: 1000 },
        },
      })),
    },
  });
  const remote = createFakeRemote([
    { relativePath: 'keep.txt', size: 5, mtimeMs: 1000 },
  ]);
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
  });

  await manager.syncRoot(root.id);
  assert.equal(remote.deletes.length, 0);
  assert.equal(remote.downloads.length, 0);
  assert.equal(remote.uploads.length, 0);
});

test('watcher error event transitions root to disconnected without throwing', async () => {
  const { store } = createStore();
  const root = store.add({ localPath: 'E:\\WatchErr', mode: 'backup' });
  let emitWatchError = null;
  const manager = new LocalFolderSyncManager({
    store,
    remote: createFakeRemote([]),
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: createFakeFs(['C:\\data\\local-sync']),
    watchFactory: (_rootPath, _onChange, onError) => {
      emitWatchError = onError;
      return { close() {} };
    },
  });

  manager.start();
  assert.equal(typeof emitWatchError, 'function');
  emitWatchError(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  assert.equal(manager.listRoots()[0].state, 'disconnected');
  await manager.stop();
});

test('locked file retry respects per-file exponential backoff deadline', async () => {
  let currentNow = 10_000;
  const { store } = createStore();
  const root = store.add({ localPath: 'D:\\Backoff', mode: 'backup' });
  const fakeFs = createFakeFs(['D:\\Backoff'], {
    'D:\\Backoff\\busy.db': { size: 42, mtimeMs: 1000 },
  });
  let attempts = 0;
  const remote = createFakeRemote([]);
  remote.uploadFile = async () => {
    attempts++;
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  };
  const manager = new LocalFolderSyncManager({
    store,
    remote,
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: fakeFs,
    watchFactory: () => ({ close() {} }),
    now: () => currentNow,
    retryBaseMs: 5000,
    retryMaxMs: 60_000,
  });

  await manager.syncRoot(root.id);
  assert.equal(attempts, 1);
  currentNow += 2000;
  await manager.syncRoot(root.id);
  assert.equal(attempts, 1);
  currentNow += 4000;
  await manager.syncRoot(root.id);
  assert.equal(attempts, 2);
  await manager.stop();
});

test('IPC optionalStringArray enforces max items and max length', async () => {
  const { store } = createStore();
  const manager = new LocalFolderSyncManager({
    store,
    remote: createFakeRemote(),
    dataDir: 'C:\\data',
    getProtectedRoots: () => ['C:\\data'],
    fsAdapter: createFakeFs(['C:\\data\\local-sync']),
    watchFactory: () => ({ close() {} }),
  });
  const ctx = { engine: { localSync: manager } };
  const tooMany = Array.from({ length: 201 }, (_unused, index) => `ex-${index}`);
  await assert.rejects(() => handleAddLocalRoot(ctx, { localPath: 'D:\\Lim', mode: 'backup', customExclusions: tooMany }));
  await assert.rejects(() => handleAddLocalRoot(ctx, { localPath: 'D:\\Lim', mode: 'backup', customExclusions: ['x'.repeat(257)] }));
});

test('WebDavLocalSyncRemoteClient deletePrefix handles 204/404/503 and confines prefix', async () => {
  let nextStatus = 204;
  const server = http.createServer((_req, res) => {
    res.statusCode = nextStatus;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const client = new WebDavLocalSyncRemoteClient({
    getEndpoint: () => ({ port: address.port, token: 'tok' }),
    listIndexNodes: () => [],
  });
  try {
    await assert.rejects(() => client.listFiles('/Fora/Host/Pasta'), /inválido/i);
    await assert.rejects(() => client.deleteFile('/Fora/Host/Pasta/a.txt'), /fora de/i);
    await assert.rejects(() => client.deletePrefix('/Fora/Host/Pasta'), /inválido/i);
    nextStatus = 204;
    assert.equal(await client.deletePrefix('/Computadores/PC/Docs (1234)'), true);
    nextStatus = 404;
    assert.equal(await client.deletePrefix('/Computadores/PC/Docs (1234)'), false);
    nextStatus = 503;
    await assert.rejects(() => client.deletePrefix('/Computadores/PC/Docs (1234)'), /503/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
