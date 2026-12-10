'use strict';
// Focused regression: tampered concurrent downloads must reject without
// leaving `<dest>.<pid>.tmp` residue and without touching the destinations.
// Reproduces the destroy-then-remove race in runDownload's failure path.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE } = require('../src/crypto');
const { executeCommand } = require('../scripts/televault-cli');

function createFakeStorage() {
  let nextMsgId = 1000;
  const messages = new Map();
  return {
    messages,
    peer: { channelId: 1n, accessHash: 2n },
    client: {
      async invoke(req) {
        if (req && req.className === 'channels.GetFullChannel') return { fullChat: { ttlPeriod: 604800 } };
        return { updates: [] };
      },
    },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile(localPath) {
      const msgId = ++nextMsgId;
      messages.set(msgId, fs.readFileSync(localPath));
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      const raw = messages.get(part.msgId);
      assert.ok(raw && Buffer.isBuffer(raw), `mensagem ${part.msgId} não encontrada`);
      if (!cryptoCtx) { yield raw.subarray(start, end + 1); return; }
      const blocks = [];
      let offset = 0;
      let blockIndex = 0;
      while (offset < raw.length) {
        const slice = raw.subarray(offset, Math.min(raw.length, offset + ENC_BLOCK_SIZE));
        blocks.push(decryptBlock(cryptoCtx.fileKey, slice, {
          fileId: cryptoCtx.fileId,
          partIndex: cryptoCtx.partIndex ?? 0,
          blockIndex,
        }));
        offset += slice.length;
        blockIndex++;
      }
      yield Buffer.concat(blocks).subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
}

test('downloads adulterados concorrentes não deixam resíduo .tmp nem tocam os destinos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-tmp-cleanup-'));
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage();
  const deps = {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    probeLocalSafety: async () => 'safe-local',
    masterKey,
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
  };
  const srcFile = path.join(dir, 'payload.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(100 * 1024));
  try {
    await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    const node = deps.index.get('/vps/payload.bin');
    storage.messages.get(node.parts[0].msgId)[10] ^= 0xff;

    const iterations = 16;
    const downloads = Array.from({ length: iterations }, async (_value, index) => {
      const dstFile = path.join(dir, `restored-${index}.bin`);
      fs.writeFileSync(dstFile, `sentinel-${index}`);
      await assert.rejects(
        () => executeCommand({ command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile }, deps),
      );
      assert.equal(fs.readFileSync(dstFile, 'utf8'), `sentinel-${index}`);
    });
    await Promise.all(downloads);
    // Let any late open from a destroyed stream materialize before asserting.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const residue = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(residue, [], 'nenhum .tmp pode sobrar após downloads adulterados concorrentes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
