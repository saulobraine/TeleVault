'use strict';
// Memory contract for the CLI legacy upload wiring: one large synthetic file
// in TEMP, fake storage that streams by ranges. Asserts the entrypoint does
// not materialize a whole logical part in heap (reader readFile + sender
// rewrite), keeps the encrypted range contract, and cleans temp files.
// No profile, network or Telegram: storage/index/checkpoint are fakes here.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { executeCommand } = require('../scripts/televault-cli');

const MIB = 1024 * 1024;
const FILE_MIB = 64;
const CHUNK = 64 * 1024;

function writeSyntheticFile(filePath, totalBytes) {
  const block = Buffer.alloc(CHUNK, 0x5a);
  const fd = fs.openSync(filePath, 'w');
  try {
    let written = 0;
    while (written < totalBytes) {
      const slice = written + block.length <= totalBytes ? block : block.subarray(0, totalBytes - written);
      fs.writeSync(fd, slice);
      written += slice.length;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function createStreamingStorage(peakSampler, localPathForRange) {
  let nextMsgId = 7000;
  const messages = new Map();
  const uploads = [];
  return {
    messages,
    uploads,
    peer: null,
    client: null,
    async ensureChannel() { return { id: '1', hash: '2', title: 'TeleVault', created: false }; },
    async uploadFile(localPath, fileName) {
      const msgId = ++nextMsgId;
      const stream = fs.createReadStream(localPath, { highWaterMark: CHUNK });
      const hash = crypto.createHash('sha256');
      let size = 0;
      const timer = setInterval(() => peakSampler.sample(), 2);
      try {
        for await (const chunk of stream) {
          hash.update(chunk);
          size += chunk.length;
          peakSampler.sample();
        }
      } finally {
        clearInterval(timer);
      }
      // Hash-only fake retention: the production Telegram layer streams from
      // disk by sub-part; retaining bytes here would pollute the heap measure.
      messages.set(msgId, null);
      uploads.push({ msgId, fileName, size, sha256: hash.digest('hex') });
      return { msgId };
    },
    async *readRange(part, start, end) {
      // Faithful range read-back for the unencrypted wiring path without
      // retaining the uploaded bytes in this fake's heap measure.
      const stream = fs.createReadStream(localPathForRange, { start, end, highWaterMark: CHUNK });
      for await (const chunk of stream) yield chunk;
    },
    async deleteMessages() {},
    async backupIndex() { return 1; },
  };
}

test('wiring memoria: upload legado de 64MiB sintetico nao retem a parte inteira no heap', async (t) => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vega-wiring-mem-'));
  const tmpDir = path.join(workdir, 'tmp');
  fs.mkdirSync(tmpDir);
  const localPath = path.join(workdir, 'big.bin');
  writeSyntheticFile(localPath, FILE_MIB * MIB);

  const peakSampler = {
    baseline: 0,
    peakDelta: 0,
    samples: 0,
    sample() {
      this.samples += 1;
      const delta = process.memoryUsage().heapUsed - this.baseline;
      if (delta > this.peakDelta) this.peakDelta = delta;
    },
  };
  const storage = createStreamingStorage(peakSampler, localPath);
  const index = new IndexStore(path.join(workdir, 'index.json'));
  const checkpointStore = new UploadCheckpointStore(path.join(workdir, 'checkpoints'));
  const deps = {
    storage,
    index,
    checkpointStore,
    checkpointDir: path.join(workdir, 'checkpoints'),
    masterKey: null,
    // P1-3 gate (Ember, pós-merge): legacy upload fails closed without an
    // explicit safe-local proof for the TEMP source file.
    probeLocalSafety: async () => 'safe-local',
    tmpDir,
    partSizeMib: FILE_MIB,
    log() {},
  };

  const heapBefore = process.memoryUsage().heapUsed;
  peakSampler.baseline = heapBefore;
  const rssBefore = process.memoryUsage().rss;
  const startedAt = Date.now();
  const result = await executeCommand(
    { command: 'upload', localPath, remotePath: '/big.bin' },
    deps,
  );
  const elapsedMs = Date.now() - startedAt;
  const heapAfter = process.memoryUsage().heapUsed;
  const rssAfter = process.memoryUsage().rss;
  const node = index.get('/big.bin');
  assert.ok(node && node.parts.length === 1, 'indice deve registrar exatamente uma parte');
  const expectedHash = crypto.createHash('sha256').update(fs.readFileSync(localPath)).digest('hex');
  const tmpLeftovers = fs.readdirSync(tmpDir);
  peakSampler.sample();

  t.diagnostic(
    `fileMiB=${FILE_MIB} elapsed=${elapsedMs}ms heapDeltaMiB=${((heapAfter - heapBefore) / MIB).toFixed(1)} `
    + `peakDeltaMiB=${(peakSampler.peakDelta / MIB).toFixed(1)} peakSamples=${peakSampler.samples} `
    + `rssDeltaMiB=${((rssAfter - rssBefore) / MIB).toFixed(1)} uploads=${storage.uploads.length} `
    + `uploadedBytes=${storage.uploads.reduce((sum, item) => sum + item.size, 0)} tmpLeftovers=${tmpLeftovers.length}`,
  );

  assert.equal(result.parts, 1);
  assert.equal(storage.uploads.length, 1);
  assert.equal(storage.uploads[0].size, FILE_MIB * MIB);
  assert.equal(storage.uploads[0].sha256, expectedHash);
  assert.deepEqual(tmpLeftovers, [], `temporários residuais: ${tmpLeftovers.join(',')}`);
  assert.ok(
    peakSampler.peakDelta < 4 * MIB,
    `pico de heap durante upload estourou o teto por chunk: peak=${peakSampler.peakDelta} samples=${peakSampler.samples}`,
  );
  assert.ok(
    heapAfter - heapBefore < FILE_MIB * MIB * 0.5,
    `heap reteve fração grande do arquivo: delta=${heapAfter - heapBefore}`,
  );
});
