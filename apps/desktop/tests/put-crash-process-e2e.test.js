'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

test('processo morto após persistir o índice e antes de remover checkpoint mantém recuperação íntegra', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-put-crash-e2e-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const indexPath = path.join(dir, 'index.json');
  const checkpointDir = path.join(dir, 'tmp', 'checkpoints');
  const reqPath = '/crash-boundary.bin';
  const index = new IndexStore(indexPath);
  index.load();
  const oldPart = { msgId: 41, size: 7, encSize: 23, chat: { type: 'channel', id: '7' }, dono: true };
  index.putFile(reqPath, {
    size: 7, parts: [oldPart], fileId: 'old-file-id',
    wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
  });
  await index.saveNow();
  await new OrphanDeleteJournal(checkpointDir).record([oldPart]);

  const childSource = [
    "const http = require('node:http');",
    "const { IndexStore } = require(process.argv[1]);",
    "const { UploadCheckpointStore } = require(process.argv[2]);",
    "const { DriveServer } = require(process.argv[3]);",
    "const index = new IndexStore(process.argv[4]);",
    "if (!index.load()) throw new Error('child could not load seeded index');",
    "UploadCheckpointStore.prototype.remove = async function() { await index.saveNow(); process.exit(73); };",
    "const storage = { async uploadFile() { return { msgId: 99, size: 7 }; }, async deleteMessages() {} };",
    "(async () => {",
    "  const server = new DriveServer({ index, storage, tmpDir: process.argv[6], token: 'crash-test-token', getMasterKey: () => Buffer.alloc(32, 1), getVaultEpoch: () => 1, getPartSizeMib: () => 1 });",
    "  const port = await server.start(0);",
    "  const body = Buffer.from('payload');",
    "  const req = http.request({ hostname: '127.0.0.1', port, path: '/crash-boundary.bin', method: 'PUT', headers: { Authorization: 'Bearer crash-test-token', 'Content-Length': body.length } }, (res) => { res.resume(); res.on('end', () => process.exit(74)); });",
    "  req.on('error', (error) => { process.stderr.write(String(error.stack || error)); process.exit(75); });",
    "  req.end(body);",
    "})().catch((error) => { process.stderr.write(String(error.stack || error)); process.exit(76); });",
  ].join('\n');

  const child = spawn(process.execPath, [
    '-e', childSource,
    require.resolve('../src/index-store'),
    require.resolve('../src/webdav/upload-checkpoint'),
    require.resolve('../src/webdav'),
    indexPath, checkpointDir, path.join(dir, 'tmp'),
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('child process timeout; stdout=' + stdout + '; stderr=' + stderr));
    }, 15000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code) => { clearTimeout(timeout); resolve(code); });
  });

  assert.equal(exitCode, 73, 'child must die at the exact commit/checkpoint boundary; stdout=' + stdout + '; stderr=' + stderr);

  const recoveredIndex = new IndexStore(indexPath);
  assert.equal(recoveredIndex.load(), true, 'index must be readable after abrupt process exit');
  assert.equal(recoveredIndex.get(reqPath).parts[0].msgId, 99, 'new index commit must survive process death');

  const recoveredCheckpoint = await new UploadCheckpointStore(checkpointDir).load(reqPath);
  assert.ok(recoveredCheckpoint, 'checkpoint must remain as the recovery witness');
  assert.equal(recoveredCheckpoint.parts[0].msgId, 99, 'checkpoint must describe the already uploaded part');

  const recoveredOrphans = await new OrphanDeleteJournal(checkpointDir).load();
  assert.deepEqual(recoveredOrphans.map((part) => part.msgId), [41], 'pre-commit journal must retain the replaced part for safe startup sweep');
});
