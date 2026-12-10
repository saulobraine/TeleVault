'use strict';

/**
 * Concurrency / backpressure pinning from the CLI-backend hunt (PUT + pool).
 *
 * 1) UploadPool release must be idempotent — releasing the same slot twice
 *    (e.g. an abort racing the completion path) must not admit an extra
 *    upload beyond maxUploads.
 * 2) runDownload already writes via writeChunksWithBackpressure on this
 *    branch; the exported helper is pinned against a slow sink so the
 *    backpressure contract cannot regress silently.
 *
 * All fakes + TEMP only; no network, no Telegram, no real profile.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHUNK = 64 * 1024;
const CHUNKS = 24; // 1.5 MiB synthetic payload

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-hunt-onyx-'));
}

// ---- 1. UploadPool release is idempotent -----------------------------------

test('UploadPool: double release does not exceed maxUploads', async () => {
  const { UploadPool } = require('../src/webdav/upload-pool');
  const pool = new UploadPool(1, () => {});
  assert.equal(pool.maxUploads, 1);
  const liveSlots = () => pool.queue.length >= 0
    ? pool._slots.length
    : -1;

  const a = await pool.acquire();
  assert.equal(liveSlots(), 1);

  let secondAdmitted = false;
  const second = pool.acquire().then((slot) => { secondAdmitted = true; return slot; });

  pool.release(a);
  pool.release(a); // duplicate release (abort racing completion)

  const b = await second;
  assert.equal(secondAdmitted, true);
  assert.equal(liveSlots(), 1, 'exactly one live slot after double release');

  // A third acquire must queue, not be admitted past the cap.
  let thirdAdmitted = false;
  const third = pool.acquire().then((slot) => { thirdAdmitted = true; return slot; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(thirdAdmitted, false, 'third upload admitted beyond maxUploads=1');
  assert.equal(liveSlots(), 1);

  pool.release(b);
  const c = await third;
  assert.equal(thirdAdmitted, true);
  assert.equal(liveSlots(), 1);
  pool.release(c);
  assert.equal(liveSlots(), 0);
});

// ---- 2. writeChunksWithBackpressure waits for drain ------------------------

test('writeChunksWithBackpressure waits for drain instead of buffering ahead of a slow sink', async () => {
  const dir = tmpDir();
  try {
    const cli = require('../scripts/televault-cli');
    assert.equal(typeof cli.writeChunksWithBackpressure, 'function');

    const { Writable } = require('node:stream');
    let flushed = 0;
    const outPath = path.join(dir, 'sink.bin');
    const sink = new Writable({
      highWaterMark: CHUNK,
      write(chunk, _enc, cb) {
        setTimeout(() => {
          fs.appendFileSync(outPath, chunk);
          flushed += chunk.length;
          cb();
        }, 15);
      },
    });

    let producedAhead = 0;
    async function* chunks() {
      for (let i = 0; i < CHUNKS; i++) {
        producedAhead = Math.max(producedAhead, (i + 1) * CHUNK - flushed);
        yield Buffer.alloc(CHUNK, 0x61);
      }
    }

    await cli.writeChunksWithBackpressure(sink, chunks());
    await new Promise((resolve) => sink.end(resolve));

    assert.equal(fs.statSync(outPath).size, CHUNK * CHUNKS);
    assert.ok(
      producedAhead <= CHUNK * 3,
      `writeChunksWithBackpressure ignored backpressure: ${producedAhead}B produced ahead of sink`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
