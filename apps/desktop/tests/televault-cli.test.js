'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE, unwrapFileKey } = require('../src/crypto');
const {
  parseCliArgs,
  loadHeadlessConfig,
  executeCommand,
} = require('../scripts/televault-cli');

function createFakeStorage(masterKey) {
  let nextMsgId = 100;
  const messages = new Map();
  const backups = [];
  const ttlCalls = [];

  return {
    messages,
    backups,
    ttlCalls,
    peer: { channelId: 1n, accessHash: 2n },
    client: {
      async invoke(req) {
        ttlCalls.push(req);
        if (req && req.className === 'channels.GetFullChannel') {
          return { fullChat: { ttlPeriod: 604800 } };
        }
        return { updates: [] };
      },
    },
    async ensureChannel() {
      return { id: '1', hash: '2', title: 'TeleVault', created: false };
    },
    async uploadFile(localPath) {
      const msgId = ++nextMsgId;
      const data = fs.readFileSync(localPath);
      messages.set(msgId, data);
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      const raw = messages.get(part.msgId);
      assert.ok(raw, `mensagem ${part.msgId} não encontrada`);
      if (!cryptoCtx) {
        yield raw.subarray(start, end + 1);
        return;
      }
      const encBlockSize = ENC_BLOCK_SIZE;
      const blocks = [];
      let offset = 0;
      let blockIdx = 0;
      while (offset < raw.length) {
        const slice = raw.subarray(offset, Math.min(raw.length, offset + encBlockSize));
        blocks.push(decryptBlock(cryptoCtx.fileKey, slice, {
          fileId: cryptoCtx.fileId,
          partIndex: cryptoCtx.partIndex ?? 0,
          blockIndex: blockIdx,
        }));
        offset += slice.length;
        blockIdx++;
      }
      const plain = Buffer.concat(blocks);
      yield plain.subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex(json, _tmpDir, key) {
      backups.push({ rev: json.rev, hasMasterKey: Boolean(key), matchesKey: key ? key.equals(masterKey) : false });
      return 999;
    },
  };
}

test('parseCliArgs valida subcomandos upload, download, ls e sync', () => {
  const up = parseCliArgs(['--data-dir', '/tmp/tv', 'upload', 'a.txt', '/docs/a.txt']);
  assert.equal(up.command, 'upload');
  assert.equal(up.localPath, 'a.txt');
  assert.equal(up.remotePath, '/docs/a.txt');

  const dl = parseCliArgs(['download', '/docs/a.txt', 'out.txt']);
  assert.equal(dl.command, 'download');
  assert.equal(dl.remotePath, '/docs/a.txt');
  assert.equal(dl.localPath, 'out.txt');

  const ls = parseCliArgs(['ls']);
  assert.equal(ls.command, 'ls');
  assert.equal(ls.remotePath, '/');

  const sync = parseCliArgs(['sync', './local', '/backup']);
  assert.equal(sync.command, 'sync');
  assert.equal(sync.localDir, './local');
  assert.equal(sync.remoteDir, '/backup');

  assert.throws(() => parseCliArgs(['upload', 'only-one']), /upload/i);
  assert.throws(() => parseCliArgs(['unknown']), /comando/i);
});

test('loadHeadlessConfig carrega credenciais de env e config.json sem Electron', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-cfg-'));
  const cfgPath = path.join(dir, 'config.json');
  const masterKey = crypto.randomBytes(32);
  fs.writeFileSync(cfgPath, JSON.stringify({
    apiId: 54321,
    apiHash: 'plain-hash',
    session: 'plain-session',
    masterKey: masterKey.toString('base64'),
    channel: { id: '77', hash: '88' },
  }));

  try {
    const loaded = loadHeadlessConfig({ configPath: cfgPath, partSizeMib: 0 }, {});
    assert.equal(loaded.apiId, 54321);
    assert.equal(loaded.apiHash, 'plain-hash');
    assert.equal(loaded.session, 'plain-session');
    assert.ok(loaded.masterKey && loaded.masterKey.equals(masterKey));

    const fromEnv = loadHeadlessConfig(
      { configPath: path.join(dir, 'missing.json'), partSizeMib: 0 },
      {
        TELEVAULT_API_ID: '11111',
        TELEVAULT_API_HASH: 'env-hash',
        TELEVAULT_SESSION: 'env-session',
        TELEVAULT_MASTER_KEY: masterKey.toString('hex'),
      }
    );
    assert.equal(fromEnv.apiId, 11111);
    assert.equal(fromEnv.apiHash, 'env-hash');
    assert.equal(fromEnv.session, 'env-session');
    assert.ok(fromEnv.masterKey && fromEnv.masterKey.equals(masterKey));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('televault-cli upload (com retomada e SetHistoryTTL), ls e download funcionam ponta a ponta com fakes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-e2e-'));
  const masterKey = crypto.randomBytes(32);
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const checkpointStore = new UploadCheckpointStore(path.join(dir, 'checkpoints'));
  const storage = createFakeStorage(masterKey);
  const srcFile = path.join(dir, 'payload.bin');
  const dstFile = path.join(dir, 'restored.bin');
  const payload = crypto.randomBytes(1500 * 1024); // ~1.5 MiB -> 2 partes com partSizeMib=1
  fs.writeFileSync(srcFile, payload);

  try {
    // Primeiro: simula falha na 2a parte para testar retomada via UploadCheckpointStore.
    const origUpload = storage.uploadFile;
    let uploadAttempts = 0;
    storage.uploadFile = async (localPath) => {
      uploadAttempts++;
      if (uploadAttempts === 2) throw new Error('TRANSIENT_NET');
      return origUpload(localPath);
    };

    await assert.rejects(
      () => executeCommand(
        { command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' },
        { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
      ),
      /TRANSIENT_NET/
    );

    const pendingCp = await checkpointStore.load('/vps/payload.bin');
    assert.ok(pendingCp && pendingCp.parts.length === 1, 'checkpoint deve guardar parte 0');

    // Retoma upload sem reenviar parte 0
    storage.uploadFile = origUpload;
    const upRes = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(upRes.parts, 2);
    assert.equal(await checkpointStore.load('/vps/payload.bin'), null, 'checkpoint deve ser limpo apos concluir');
    assert.ok(storage.ttlCalls.some((c) => c.className === 'messages.SetHistoryTTL' && c.period === 0));
    assert.ok(storage.backups.some((b) => b.matchesKey));

    const node = index.get('/vps/payload.bin');
    assert.ok(node && node.fileId && node.wrappedKey);
    assert.ok(unwrapFileKey(masterKey, node.wrappedKey, node.fileId));

    // ls
    const lsRes = await executeCommand(
      { command: 'ls', remotePath: '/vps' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(lsRes.entries.length, 1);
    assert.equal(lsRes.entries[0].path, '/vps/payload.bin');

    // download
    await executeCommand(
      { command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(fs.readFileSync(dstFile).compare(payload), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('televault-cli sync envia arquivos novos e pula arquivos ja sincronizados', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-sync-'));
  const syncRoot = path.join(dir, 'local-sync');
  fs.mkdirSync(path.join(syncRoot, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(syncRoot, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(syncRoot, 'sub', 'b.txt'), 'bravo');

  const masterKey = crypto.randomBytes(32);
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const checkpointStore = new UploadCheckpointStore(path.join(dir, 'checkpoints'));
  const storage = createFakeStorage(masterKey);

  try {
    const first = await executeCommand(
      { command: 'sync', localDir: syncRoot, remoteDir: '/vps-sync' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(first.uploaded, 2);
    assert.equal(first.skipped, 0);

    const second = await executeCommand(
      { command: 'sync', localDir: syncRoot, remoteDir: '/vps-sync' },
      { storage, index, checkpointStore, masterKey, tmpDir: dir, partSizeMib: 1, log: () => {} }
    );
    assert.equal(second.uploaded, 0);
    assert.equal(second.skipped, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
