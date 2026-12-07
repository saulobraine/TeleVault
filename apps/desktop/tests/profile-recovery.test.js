'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { recoverSafeProfileFiles, shouldRunGenericLegacyDataRecovery } = require('../src/main/profile-recovery');

async function dirs(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-profile-recovery-'));
  const source = path.join(root, 'old');
  const target = path.join(root, 'new');
  await fs.mkdir(source);
  await fs.mkdir(target);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { source, target };
}

test('generic legacy migration is disabled whenever a Cloud Files origin was redirected', () => {
  assert.equal(shouldRunGenericLegacyDataRecovery(undefined), true);
  assert.equal(shouldRunGenericLegacyDataRecovery('C:\\Users\\admin\\AppData\\Roaming\\televault'), false);
});

test('safe profile recovery copies only allowlisted confirmed local files and preserves source', async (t) => {
  const { source, target } = await dirs(t);
  await fs.writeFile(path.join(source, 'config.json'), '{"letter":"T"}');
  await fs.writeFile(path.join(source, 'indice.json'), '{"nodes":[]}');
  await fs.writeFile(path.join(source, 'unlisted-secret.db'), 'must not migrate');
  const result = await recoverSafeProfileFiles(source, target, [
    { name: 'config.json', maxBytes: 1024 },
    { name: 'indice.json', maxBytes: 2048 },
    { name: 'other.bin', maxBytes: 2048 },
  ], { probe: async () => 'safe-local' });
  assert.deepEqual(result.copied.sort(), ['config.json', 'indice.json']);
  assert.deepEqual(await fs.readFile(path.join(source, 'config.json'), 'utf8'), '{"letter":"T"}');
  assert.deepEqual(await fs.readFile(path.join(target, 'config.json'), 'utf8'), '{"letter":"T"}');
  assert.equal(await fs.access(path.join(target, 'unlisted-secret.db')).then(() => true, () => false), false);
  assert.deepEqual(result.skipped, [{ name: 'other.bin', status: 'missing' }]);
});

test('profile recovery never overwrites newer target files on collision', async (t) => {
  const { source, target } = await dirs(t);
  await fs.writeFile(path.join(source, 'config.json'), 'old');
  await fs.writeFile(path.join(target, 'config.json'), 'new');
  const result = await recoverSafeProfileFiles(source, target, [{ name: 'config.json', maxBytes: 100 }], { probe: () => 'safe-local' });
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped, [{ name: 'config.json', status: 'collision' }]);
  assert.equal(await fs.readFile(path.join(target, 'config.json'), 'utf8'), 'new');
});

test('Cloud Files or ambiguous source probe fails closed without copying', async (t) => {
  const { source, target } = await dirs(t);
  await fs.writeFile(path.join(source, 'config.json'), 'secret');
  for (const safety of ['cloud-files', 'unknown']) {
    const result = await recoverSafeProfileFiles(source, target, [{ name: 'config.json', maxBytes: 100 }], { probe: async () => safety });
    assert.deepEqual(result.copied, []);
    assert.deepEqual(result.skipped, [{ name: 'config.json', status: safety }]);
  }
  assert.equal(await fs.access(path.join(target, 'config.json')).then(() => true, () => false), false);
  assert.equal(await fs.readFile(path.join(source, 'config.json'), 'utf8'), 'secret');
});

test('profile recovery discards staged copy if source identity changes during the operation', async (t) => {
  const { source, target } = await dirs(t);
  const sourceFile = path.join(source, 'config.json');
  await fs.writeFile(sourceFile, 'stable-source');
  let staged = false;
  let sourceSnapshots = 0;
  const lstat = async (filePath) => {
    const stat = await fs.lstat(filePath);
    if (filePath !== sourceFile) return stat;
    sourceSnapshots++;
    if (!staged) return stat;
    return {
      isFile: () => false,
      isSymbolicLink: () => false,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  };
  const result = await recoverSafeProfileFiles(source, target, [{ name: 'config.json', maxBytes: 100 }], {
    probe: () => 'safe-local',
    lstat,
    copyFile: async (src, dest, mode) => {
      await fs.copyFile(src, dest, mode);
      staged = true;
    },
  });
  assert.equal(staged, true, 'staging copy should happen after the two source checks');
  assert.equal(sourceSnapshots, 3, 'source identity is revalidated after staging');
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped, [{ name: 'config.json', status: 'changed' }]);
  assert.equal(await fs.readFile(sourceFile, 'utf8'), 'stable-source');
  assert.equal(await fs.access(path.join(target, 'config.json')).then(() => true, () => false), false);
  assert.deepEqual((await fs.readdir(target)), [], 'staging file is removed after source changes');
});

test('profile recovery publishes with atomic hard link and preserves concurrent EEXIST target', async (t) => {
  const { source, target } = await dirs(t);
  await fs.writeFile(path.join(source, 'config.json'), 'source');
  let links = 0;
  const link = async (staging, destination) => {
    links++;
    await fs.writeFile(destination, 'concurrent-writer');
    const error = Object.assign(new Error('destination exists'), { code: 'EEXIST' });
    throw error;
  };
  const result = await recoverSafeProfileFiles(source, target, [{ name: 'config.json', maxBytes: 100 }], {
    probe: () => 'safe-local',
    link,
  });
  assert.equal(links, 1);
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped, [{ name: 'config.json', status: 'collision' }]);
  assert.equal(await fs.readFile(path.join(source, 'config.json'), 'utf8'), 'source');
  assert.equal(await fs.readFile(path.join(target, 'config.json'), 'utf8'), 'concurrent-writer');
  assert.deepEqual((await fs.readdir(target)), ['config.json'], 'staging file removed without deleting winner');
});

test('profile recovery hard-link failure leaves no partial target and keeps source/staging safe', async (t) => {
  const { source, target } = await dirs(t);
  const sourceFile = path.join(source, 'indice.json');
  await fs.writeFile(sourceFile, '{"nodes":[]}');
  const result = await recoverSafeProfileFiles(source, target, [{ name: 'indice.json', maxBytes: 100 }], {
    probe: () => 'safe-local',
    link: async () => { throw Object.assign(new Error('link I/O failure'), { code: 'EIO' }); },
  });
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped, [{ name: 'indice.json', status: 'failed' }]);
  assert.equal(await fs.readFile(sourceFile, 'utf8'), '{"nodes":[]}');
  assert.equal(await fs.access(path.join(target, 'indice.json')).then(() => true, () => false), false);
  assert.deepEqual(await fs.readdir(target), []);
});

test('profile recovery retries staging cleanup and reports residual without deleting profile/source files', async (t) => {
  const { source, target } = await dirs(t);
  const sourceFile = path.join(source, 'config.json');
  await fs.writeFile(sourceFile, 'source');
  let removals = 0;
  const logs = [];
  const result = await recoverSafeProfileFiles(source, target, [{ name: 'config.json', maxBytes: 100 }], {
    probe: () => 'safe-local',
    removeFile: async () => { removals++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); },
    onCleanupResidual: (name, code) => logs.push([name, code]),
  });
  assert.deepEqual(result.copied, ['config.json']);
  assert.deepEqual(result.cleanupResidual, ['config.json']);
  assert.equal(removals, 3, 'staging cleanup retries are bounded');
  assert.deepEqual(logs, [['config.json', 'EBUSY']]);
  assert.equal(await fs.readFile(sourceFile, 'utf8'), 'source');
  assert.equal(await fs.readFile(path.join(target, 'config.json'), 'utf8'), 'source');
  assert.equal((await fs.readdir(target)).length, 2, 'published file and retained staging file are both visible; no other file is touched');
});

test('profile recovery rejects path traversal, oversized, and symlink entries', async (t) => {
  const { source, target } = await dirs(t);
  await fs.writeFile(path.join(source, 'oversized.json'), 'x'.repeat(20));
  await fs.writeFile(path.join(source, 'real.json'), '{}');
  await fs.writeFile(path.join(source, 'linked.json'), '{}');
  const result = await recoverSafeProfileFiles(source, target, [
    { name: '../escape', maxBytes: 100 },
    { name: 'oversized.json', maxBytes: 10 },
    { name: 'linked.json', maxBytes: 100 },
  ], {
    probe: () => 'safe-local',
    lstat: async (filePath) => {
      if (path.basename(filePath) === 'linked.json') return { isFile: () => true, isSymbolicLink: () => true, size: 2 };
      return fs.lstat(filePath);
    },
  });
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped.map((item) => item.status), ['invalid', 'invalid', 'invalid']);
});
