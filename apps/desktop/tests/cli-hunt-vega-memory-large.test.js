'use strict';
// Memory hunt: streaming upload of one large synthetic part must stay bounded
// by chunk size, not by part size. Synthetic TEMP file only; no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { UploadCore } = require('../src/cli/upload-core');

const MIB = 1024 * 1024;
const PART_MIB = 16;
const CHUNK = 64 * 1024;

class TempPayload {
  constructor(filePath, byteLength) {
    this.filePath = filePath;
    this.byteLength = byteLength;
    this.bytesRead = 0;
  }

  async *openStream() {
    const stream = fs.createReadStream(this.filePath, { highWaterMark: CHUNK });
    for await (const chunk of stream) {
      this.bytesRead += chunk.length;
      yield chunk;
    }
  }

  async close() {
    await fs.promises.rm(this.filePath, { force: true });
  }
}

test('memoria: parte sintetica de 16MiB via streaming mantem heap limitado por chunk', async (t) => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-vega-mem-'));
  try {
    const partPath = path.join(workdir, 'part.bin');
    const block = Buffer.alloc(CHUNK, 0x5a);
    const hash = crypto.createHash('sha256');
    const writeStream = fs.createWriteStream(partPath);
    let written = 0;
    const total = PART_MIB * MIB;
    while (written < total) {
      const slice = block;
      hash.update(slice);
      written += slice.length;
      if (!writeStream.write(slice)) await new Promise((resolve) => writeStream.once('drain', resolve));
    }
    await new Promise((resolve) => writeStream.end(resolve));
    const expectedSha = hash.digest('hex');

    let maxLiveChunkBytes = 0;
    let received = 0;
    const streamReader = {
      async openPart(plan) {
        assert.equal(plan.encSize, total);
        return new TempPayload(partPath, total);
      },
    };
    const streamSender = {
      async sendPartStream(plan, payload) {
        const local = crypto.createHash('sha256');
        let live = 0;
        for await (const chunk of payload.openStream()) {
          live += chunk.length;
          maxLiveChunkBytes = Math.max(maxLiveChunkBytes, live);
          local.update(chunk);
          received += chunk.length;
          live -= chunk.length;
        }
        assert.equal(local.digest('hex'), expectedSha);
        return { msgId: 424242 };
      },
    };

    const beforeHeap = process.memoryUsage().heapUsed;
    const core = new UploadCore({
      streamReader,
      streamSender,
      sleep: async () => {},
      random: () => 0,
    });
    const result = await core.uploadFile({
      checkpointKey: '/mem-big.bin',
      totalPlainSize: total,
      contentDigest: 'digest-mem-big',
      partSizeMib: PART_MIB,
      concurrency: 1,
      maxAttempts: 1,
    });
    const afterHeap = process.memoryUsage().heapUsed;
    t.diagnostic(
      `partMiB=${PART_MIB} received=${received} maxLiveChunk=${maxLiveChunkBytes} `
      + `heapDeltaMiB=${((afterHeap - beforeHeap) / MIB).toFixed(1)} parts=${result.parts.length}`,
    );
    assert.equal(received, total);
    assert.equal(result.parts.length, 1);
    assert.ok(maxLiveChunkBytes <= CHUNK * 4, `live bytes por chunk explodiu: ${maxLiveChunkBytes}`);
    assert.ok(afterHeap - beforeHeap < PART_MIB * MIB, 'heap reteve a parte inteira apos upload');
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});
