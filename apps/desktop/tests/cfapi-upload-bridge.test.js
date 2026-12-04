'use strict';

/**
 * CfApi Phase 3 — real WebDAV client over a fake loopback server.
 * No DriveServer, no Telegram, no encryption: the server only asserts the
 * wire contract (method, path, Bearer token, Content-Length, Destination).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  CfApiRemoteBridge,
  toRemotePath,
  encodeRemotePath,
} = require('../src/cfapi/upload-bridge');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cfapi-bridge-'));
}

/** Fake DriveServer: records every request and answers from `handler`. */
async function startServer(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const record = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        contentLength: req.headers['content-length'],
        destination: req.headers.destination,
        bytes: Buffer.concat(chunks).length,
      };
      seen.push(record);
      const reply = handler(record) || { status: 200, body: '' };
      res.writeHead(reply.status, reply.headers || {});
      res.end(reply.body || '');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    seen,
    baseUrl: `http://127.0.0.1:${port}`,
    // Keep-alive sockets would otherwise hold server.close() open.
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

function makeBridge(baseUrl, extra = {}) {
  return new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl,
    token: 'tok-123',
    send: async () => ({ ok: true }),
    log: () => {},
    timeoutMs: 5000,
    ...extra,
  });
}

test('upload-bridge: paths map from the SyncRoot to a WebDAV path', () => {
  assert.equal(toRemotePath('C:\\Sync', 'C:\\Sync\\docs\\a.txt'), '/docs/a.txt');
  assert.equal(toRemotePath('C:\\Sync\\', 'c:\\sync\\a b.txt'), '/a b.txt');
  assert.throws(() => toRemotePath('C:\\Sync', 'C:\\Elsewhere\\a.txt'), /fora da SyncRoot/);
  assert.equal(encodeRemotePath('/a b/c.txt'), '/a%20b/c.txt');
});

test('upload-bridge: uploadFile PUTs the file with Bearer and exact Content-Length', async () => {
  const srv = await startServer(() => ({ status: 201 }));
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'hello.txt');
    fs.writeFileSync(file, 'hello world');
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    const res = await bridge.uploadFile(file);

    assert.equal(srv.seen.length, 1);
    const req = srv.seen[0];
    assert.equal(req.method, 'PUT');
    assert.equal(req.url, '/hello.txt');
    assert.equal(req.auth, 'Bearer tok-123');
    assert.equal(req.contentLength, String('hello world'.length));
    assert.equal(req.bytes, 'hello world'.length);

    assert.equal(res.size, 11);
    assert.ok(res.encSize > res.size, 'encSize must include per-block overhead');
    assert.match(res.fileId, /^[0-9a-f]{32}$/);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload-bridge: uploadFile returns a stable fileId for the same path', async () => {
  const srv = await startServer(() => ({ status: 201 }));
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'x.bin');
    fs.writeFileSync(file, 'abc');
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    const a = await bridge.uploadFile(file);
    const b = await bridge.uploadFile(file);
    assert.equal(a.fileId, b.fileId);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload-bridge: deleteFile sends DELETE to the mapped path', async () => {
  const srv = await startServer(() => ({ status: 204 }));
  const bridge = makeBridge(srv.baseUrl);
  await bridge.deleteFile('C:\\Sync\\docs\\gone.txt');
  await srv.close();
  assert.equal(srv.seen[0].method, 'DELETE');
  assert.equal(srv.seen[0].url, '/docs/gone.txt');
  assert.equal(srv.seen[0].auth, 'Bearer tok-123');
});

test('upload-bridge: renameFile sends MOVE with an absolute Destination', async () => {
  const srv = await startServer(() => ({ status: 201 }));
  const bridge = makeBridge(srv.baseUrl);
  await bridge.renameFile('C:\\Sync\\old name.txt', 'C:\\Sync\\new name.txt');
  await srv.close();
  const req = srv.seen[0];
  assert.equal(req.method, 'MOVE');
  assert.equal(req.url, '/old%20name.txt');
  assert.equal(req.destination, `${srv.baseUrl}/new%20name.txt`);
});

test('upload-bridge: setInSyncState delegates to the sidecar send', async () => {
  const sent = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    send: async (cmd) => { sent.push(cmd); return { ok: true }; },
    log: () => {},
  });
  await bridge.setInSyncState('C:\\Sync\\a.txt', 2);
  assert.deepEqual(sent, [{ action: 'setInSyncState', path: 'C:\\Sync\\a.txt', state: 2 }]);
});

test('upload-bridge: 401, 409, 500 and 507 become descriptive errors', async () => {
  const cases = [
    [401, /401/],
    [409, /409/],
    [500, /500/],
    [507, /507/],
  ];
  for (const [status, pattern] of cases) {
    const srv = await startServer(() => ({ status }));
    const bridge = makeBridge(srv.baseUrl);
    await assert.rejects(() => bridge.deleteFile('C:\\Sync\\f.txt'), pattern, `status ${status}`);
    await srv.close();
  }
});

test('upload-bridge: 404 is surfaced as a failure, not swallowed', async () => {
  const srv = await startServer(() => ({ status: 404 }));
  const bridge = makeBridge(srv.baseUrl);
  await assert.rejects(() => bridge.deleteFile('C:\\Sync\\missing.txt'), /404/);
  await srv.close();
});

test('upload-bridge: a stalled server hits the configured timeout', async () => {
  const srv = await startServer(() => ({ status: 200 }));
  // A handler that never answers: hold the socket open.
  const stuck = http.createServer(() => {});
  await new Promise((resolve) => stuck.listen(0, '127.0.0.1', resolve));
  const port = stuck.address().port;
  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: `http://127.0.0.1:${port}`,
    token: 't',
    send: async () => ({ ok: true }),
    log: () => {},
    timeoutMs: 250,
  });
  await assert.rejects(() => bridge.deleteFile('C:\\Sync\\a.txt'), /tempo esgotado/);
  await new Promise((resolve) => {
    stuck.closeAllConnections();
    stuck.close(resolve);
  });
  await srv.close();
});
