'use strict';

/**
 * Streaming PUT is judged by INACTIVITY, not by one total deadline.
 *
 * Production (main-2026-12-08.log, dev.6): a 1494 MB mp4 got exactly 747000 ms —
 * the theoretical minimum at 2 MB/s — with zero slack, so any dip killed it and
 * it restarted from zero. `requestTimeoutMs` stays as-is (the bodiless-request
 * deadline and the existing contract); a streaming body gets an idle timer that
 * renews on progress plus a total backstop.
 *
 * Real HTTP on 127.0.0.1:0, real streams, injected millisecond timers — no
 * external network and no multi-minute waits.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const {
  CfApiRemoteBridge,
  requestTimeoutMs,
  backstopTimeoutMs,
  IDLE_TIMEOUT_MS,
  BACKSTOP_MIN_BPS,
  BACKSTOP_GRACE_MS,
  BACKSTOP_MAX_MS,
} = require('../src/cfapi/upload-bridge');

const MB = 1024 * 1024;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-stall-'));
}

/** Local server. `consume: false` accepts the connection and never reads. */
async function startServer({ consume = true } = {}) {
  let bodyBytes = 0;
  const server = http.createServer((req, res) => {
    if (!consume) return; // hold the socket open, never drain the body
    req.on('data', (c) => { bodyBytes += c.length; });
    req.on('end', () => { res.writeHead(201); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    get bytes() { return bodyBytes; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/** A readable emitting `chunks` payloads, one every `intervalMs`, then EOF. */
function pacedStream(chunks, { size = 8 * 1024, intervalMs = 60 } = {}) {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= chunks) { this.push(null); return; }
      setTimeout(() => {
        sent++;
        this.push(Buffer.alloc(size, 0x61));
      }, intervalMs);
    },
  });
}

function bridgeFor(baseUrl, dir, extra = {}) {
  return new CfApiRemoteBridge({
    syncRootPath: dir,
    baseUrl,
    token: 't',
    send: async () => ({ ok: true }),
    log: () => {},
    ...extra,
  });
}

// ---- 1. slow but progressing upload does NOT fail ----------------------

test('1. an upload progressing across 3+ idle windows still completes', async () => {
  const dir = tmpDir();
  const server = await startServer();
  try {
    const idleMs = 100;
    const chunks = 10;                 // 10 * 60ms = 600ms => 6 idle windows
    const stream = pacedStream(chunks, { intervalMs: 60 });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: idleMs, backstopMs: 30_000 });
    const startedAt = Date.now();
    const res = await bridge._send('PUT', '/slow.bin', {
      stream,
      headers: { 'Content-Length': chunks * 8 * 1024 },
      contentLength: chunks * 8 * 1024,
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 201, 'progress must keep the transfer alive');
    assert.ok(elapsed > idleMs * 3, `transfer lasted ${elapsed}ms, expected well past 3x idle (${idleMs * 3}ms)`);
    assert.equal(server.bytes, chunks * 8 * 1024, 'every byte reached the server');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2. stalled upload fails by inactivity -----------------------------
// Contrato b1370de: o idle arma SOMENTE com chunk real sustentado do tap
// (>=2). Um stall apos o inicio (>=2 chunks reais, depois silencio) e
// governado pelo idle; 1 chunk sozinho e a rajada gateada medida em
// producao e NAO arma — quem encerra esse regime e o backstop total.

test('2. a stream that stalls after sustained progress fails with a "sem progresso" message', async () => {
  const dir = tmpDir();
  const server = await startServer({ consume: false });
  try {
    const stalled = new Readable({
      read() {
        if (this._sent >= 2) return;   // two real chunks, then silence forever
        this._sent = (this._sent || 0) + 1;
        this.push(Buffer.alloc(1024, 0x62));
      },
    });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: 120, backstopMs: 30_000 });
    await assert.rejects(
      () => bridge._send('PUT', '/stalled.bin', {
        stream: stalled,
        headers: { 'Content-Length': 4096 },
        contentLength: 4096,
      }),
      (err) => {
        assert.match(err.message, /sem progresso/);
        return true;
      },
    );
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2b. single-chunk gated burst dies on the backstop, never idle -------

test('2b. a stream that stops after a single chunk dies on the total backstop, never on idle', async () => {
  const dir = tmpDir();
  const server = await startServer({ consume: false });
  try {
    const stalled = new Readable({
      read() {
        if (this._sent) return;        // one chunk only (gated burst, tap=1), then silence
        this._sent = true;
        this.push(Buffer.alloc(1024, 0x62));
      },
    });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: 120, backstopMs: 600 });
    const startedAt = Date.now();
    await assert.rejects(
      () => bridge._send('PUT', '/stalled-one-chunk.bin', {
        stream: stalled,
        headers: { 'Content-Length': 4096 },
        contentLength: 4096,
      }),
      (err) => {
        assert.match(err.message, /limite total/);
        assert.doesNotMatch(err.message, /sem progresso/);
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 5000, 'bounded by the backstop, not by the 30s default');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. progressing upload that exceeds the backstop fails --------------

test('3. a progressing upload that outlives the backstop fails with the total limit', async () => {
  const dir = tmpDir();
  const server = await startServer();
  try {
    // Progresses every 40ms, so idle never trips, but the 150ms cap does.
    const stream = pacedStream(40, { size: 1024, intervalMs: 40 });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: 5_000, backstopMs: 150 });
    await assert.rejects(
      () => bridge._send('PUT', '/tooslow.bin', {
        stream,
        headers: { 'Content-Length': 40 * 1024 },
        contentLength: 40 * 1024,
      }),
      (err) => {
        assert.match(err.message, /limite total/);
        return true;
      },
    );
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 4. existing contract stays intact ---------------------------------

test('4. requestTimeoutMs contract is untouched and backstop only relaxes', () => {
  assert.equal(requestTimeoutMs(undefined, 1 * MB), 120_000);
  assert.equal(requestTimeoutMs(600_000, 1), 600_000);
  assert.equal(requestTimeoutMs(undefined, undefined), 120_000);
  assert.ok(requestTimeoutMs(undefined, 3 * 1024 * MB) >= 1_500_000);

  // The production file that failed dead-on-arrival now has slack.
  const large = 1494 * MB;
  assert.ok(backstopTimeoutMs(undefined, large) > 747_000, 'must exceed the old exact deadline');
  assert.equal(backstopTimeoutMs(undefined, large, 1), Math.max(requestTimeoutMs(undefined, large), Math.ceil(large / BACKSTOP_MIN_BPS) * 1000 + BACKSTOP_GRACE_MS));

  assert.equal(IDLE_TIMEOUT_MS, 120_000);
});

test('5. backstop scales with concurrency instead of cutting slow-but-healthy uploads', () => {
  const body = 100 * MB;
  const at1 = backstopTimeoutMs(undefined, body, 1);
  const at20 = backstopTimeoutMs(undefined, body, 20);
  const at100 = backstopTimeoutMs(undefined, body, 100);
  assert.ok(at20 > at1, '20 concurrent uploads must get a longer cap each');
  assert.ok(at100 >= at20);
  // Production cut 100 MB at 490s; at 20 concurrent it must be far beyond that.
  assert.ok(at20 > 490_000 * 4, `expected >> 490s at 20 concurrent, got ${at20}`);

  // The measured production median is ~0.2 MB/s per upload at 20 concurrent,
  // so the old flat 0.5 MB/s floor was faster than reality.
  const observedPerStreamBps = (100 * MB) / 490;
  assert.ok(BACKSTOP_MIN_BPS / 20 < observedPerStreamBps, 'the old flat floor was faster than reality');

  // A day is the absolute ceiling, so a pathological case still terminates.
  const huge = 2048 * MB;
  assert.equal(backstopTimeoutMs(undefined, huge, 100), BACKSTOP_MAX_MS);
  assert.ok(BACKSTOP_MAX_MS <= 24 * 60 * 60 * 1000);

  // Concurrency never tightens the cap: a small body at high parallelism still
  // gets at least the single-stream value.
  assert.ok(backstopTimeoutMs(undefined, 1 * MB, 20) >= backstopTimeoutMs(undefined, 1 * MB, 1));
});
