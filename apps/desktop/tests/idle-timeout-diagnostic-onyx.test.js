'use strict';
/**
 * Diagnostic for the 120s idle timeout in CfApiRemoteBridge._send.
 *
 * Server consumes SLOWLY (backpressure: reads a chunk every 90ms), client
 * stream is a real fs.ReadStream over a synthetic large file in TEMP. Idle
 * timeout is shrunk to 600ms for the test (production is 120000ms; the
 * mechanism and margin scale identically).
 *
 *  A slow-but-progressing: server drains steadily, never silent for the idle
 *    window -> must COMPLETE (bytes renew the timer via the tap).
 *  B contention stall: server stops reading (paused receiver / flood
 *    backoff) while the client file is ready -> must FAIL by idle timeout.
 *  C heartbeat-only: response trickle without request progress -> must
 *    still fail (backstop), proving no heartbeat keeps a stalled PUT alive.
 *
 * TEMP + fakes only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const IDLE_MS = 600;

function tmpFile(t, sizeMB) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const filePath = path.join(root, 'big.bin');
  fs.writeFileSync(filePath, Buffer.alloc(sizeMB * 1024 * 1024, 0x5a));
  return { root, filePath };
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function bridge(baseUrl, root, extra = {}) {
  return new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl,
    token: 't',
    send: async () => ({ ok: true }),
    log: () => {},
    ...extra,
  });
}

test('A: slow-but-progressing large part survives many idle windows (real bytes renew)', async (t) => {
  const { root, filePath } = tmpFile(t, 2);
  let received = 0;
  const baseUrl = await startServer(t, (req, res) => {
    if (req.method === 'PROPFIND') { res.writeHead(207); res.end('<collection/>'); return; }
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
    // Steady slow drain: pause 30ms per chunk. Pipeline buffering can batch
    // several chunks before they reach the tap, but with idle=600ms the gaps
    // stay well inside the window while total elapsed spans many windows.
    req.on('data', (c) => { received += c.length; req.pause(); setTimeout(() => req.resume(), 30); });
    req.on('end', () => { res.writeHead(201); res.end(); });
  });
  const size = fs.statSync(filePath).size;
  const b = bridge(baseUrl, root, { idleTimeoutMs: IDLE_MS, backstopMs: 60000 });
  const started = Date.now();
  const out = await b.uploadFile(filePath);
  const elapsed = Date.now() - started;
  assert.equal(out.size, size);
  assert.equal(received, size, 'every byte reached server');
  assert.ok(elapsed > IDLE_MS, `elapsed ${elapsed}ms exceeds one idle window (${IDLE_MS}ms) yet completed on renewed progress`);
});

test('B: contention stall (server stops reading) fails by idle timeout, not hang', async (t) => {
  const { root, filePath } = tmpFile(t, 2);
  let stallStarted = 0;
  const baseUrl = await startServer(t, (req, res) => {
    if (req.method === 'PROPFIND') { res.writeHead(207); res.end('<collection/>'); return; }
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
    let n = 0;
    req.on('data', () => { n++; if (n === 1) { stallStarted = Date.now(); req.pause(); } });
    req.on('end', () => { res.writeHead(201); res.end(); });
  });
  const b = bridge(baseUrl, root, { idleTimeoutMs: IDLE_MS, backstopMs: 60000 });
  await assert.rejects(
    () => b.uploadFile(filePath),
    (err) => {
      assert.match(err.message, /sem progresso.*idle timeout/);
      return true;
    },
  );
  assert.ok(Date.now() - stallStarted < 5000, 'failed promptly after idle window, not at backstop');
});

test('C: response heartbeat alone does not fake request progress', async (t) => {
  const { root, filePath } = tmpFile(t, 1);
  const baseUrl = await startServer(t, (req, res) => {
    if (req.method === 'PROPFIND') { res.writeHead(207); res.end('<collection/>'); return; }
    if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
    res.writeHead(100);
    const iv = setInterval(() => { try { res.write('x'); } catch {} }, 100);
    req.on('close', () => clearInterval(iv));
  });
  const b = bridge(baseUrl, root, { idleTimeoutMs: IDLE_MS, backstopMs: 1800 });
  const started = Date.now();
  await assert.rejects(
    () => b.uploadFile(filePath),
    (err) => {
      assert.ok(/sem progresso|limite total/.test(err.message), err.message);
      return true;
    },
  );
  assert.ok(Date.now() - started < 5000, 'stalled PUT bounded by backstop');
});
