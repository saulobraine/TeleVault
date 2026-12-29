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
  IDLE_TIMEOUT_MS,
  IDLE_TIMEOUT_SMALL_BYTES,
  IDLE_TIMEOUT_LARGE_BYTES,
  IDLE_TIMEOUT_SMALL_MS,
  IDLE_TIMEOUT_MEDIUM_MS,
  IDLE_TIMEOUT_LARGE_MS,
  resolveIdleTimeoutMs,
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
        expectedIndexVersion: req.headers['x-televault-expected-index-version'],
        sourceMtimeMs: req.headers['x-televault-source-mtime-ms'],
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

test('upload-bridge: forwards index CAS token and surfaces 412 as a remote version conflict', async () => {
  let calls = 0;
  const srv = await startServer(() => ({ status: ++calls === 1 ? 201 : 412 }));
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'cas.txt');
    fs.writeFileSync(file, 'cas fixture');
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    const token = `tv1:${'a'.repeat(64)}`;
    await bridge.uploadFile(file, { expectedIndexVersion: token });
    assert.equal(srv.seen[0].expectedIndexVersion, token);
    await assert.rejects(
      () => bridge.uploadFile(file, { expectedIndexVersion: null }),
      (error) => error.code === 'EINDEXVERSIONCONFLICT',
    );
    assert.equal(srv.seen[1].expectedIndexVersion, 'absent');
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

test('upload-bridge: setInSyncState converts absolute path to SyncRoot-relative path', async () => {
  const sent = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    send: async (cmd) => { sent.push(cmd); return { ok: true }; },
    log: () => {},
  });
  await bridge.setInSyncState('C:\\Sync\\a.txt', 2);
  assert.deepEqual(sent, [{ action: 'setInSyncState', path: 'a.txt', state: 2 }]);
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

test('upload-bridge: cria hierarquia MKCOL antes do PUT de arquivo aninhado', async () => {
  const directories = new Set(['/']);
  const srv = await startServer((req) => {
    const url = decodeURIComponent(req.url);
    if (req.method === 'PROPFIND') {
      if (!directories.has(url)) return { status: 404 };
      return {
        status: 207,
        body: '<D:multistatus><D:resourcetype><D:collection/></D:resourcetype></D:multistatus>',
      };
    }
    if (req.method === 'MKCOL') {
      const parent = path.posix.dirname(url);
      if (!directories.has(parent)) return { status: 409 };
      directories.add(url);
      return { status: 201 };
    }
    return { status: req.method === 'PUT' ? 201 : 405 };
  });
  const dir = tmpDir();
  try {
    const nested = path.join(dir, 'Imported', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    const file = path.join(nested, 'inside.txt');
    fs.writeFileSync(file, 'payload');
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    await bridge.uploadFile(file);

    assert.deepEqual(srv.seen.map(({ method, url }) => [method, url]), [
      ['PROPFIND', '/Imported'], ['MKCOL', '/Imported'],
      ['PROPFIND', '/Imported/nested'], ['MKCOL', '/Imported/nested'],
      ['PUT', '/Imported/nested/inside.txt'],
    ]);
    assert.deepEqual([...directories].sort(), ['/', '/Imported', '/Imported/nested']);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload-bridge: mantém retryável um MKCOL falho e não envia PUT prematuro', async () => {
  const directories = new Set(['/']);
  let failOnce = true;
  const srv = await startServer((req) => {
    const url = decodeURIComponent(req.url);
    if (req.method === 'PROPFIND') {
      if (!directories.has(url)) return { status: 404 };
      return { status: 207, body: '<D:collection/>' };
    }
    if (req.method === 'MKCOL') {
      if (failOnce) { failOnce = false; return { status: 500 }; }
      directories.add(url);
      return { status: 201 };
    }
    return { status: req.method === 'PUT' ? 201 : 405 };
  });
  const dir = tmpDir();
  try {
    const nested = path.join(dir, 'NewFolder');
    fs.mkdirSync(nested);
    const file = path.join(nested, 'retry.txt');
    fs.writeFileSync(file, 'retry');
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    await assert.rejects(() => bridge.uploadFile(file), /500/);
    assert.equal(srv.seen.some((request) => request.method === 'PUT'), false);
    await bridge.uploadFile(file);
    assert.equal(srv.seen.at(-1).method, 'PUT');
    assert.equal(directories.has('/NewFolder'), true);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload-bridge: não trata arquivo pai existente como diretório nem o sobrescreve', async () => {
  const srv = await startServer((req) => {
    if (req.method === 'PROPFIND') return { status: 207, body: '<D:resourcetype/>' };
    return { status: 405 };
  });
  const dir = tmpDir();
  try {
    const nested = path.join(dir, 'conflict');
    fs.mkdirSync(nested);
    const file = path.join(nested, 'child.txt');
    fs.writeFileSync(file, 'child');
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    await assert.rejects(() => bridge.uploadFile(file), /não é diretório/);
    assert.equal(srv.seen.some((request) => request.method === 'MKCOL' || request.method === 'PUT'), false);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload-bridge: MOVE cria/verifica diretório destino antes de renomear arquivo', async () => {
  const directories = new Set(['/']);
  const srv = await startServer((req) => {
    const url = decodeURIComponent(req.url);
    if (req.method === 'PROPFIND') {
      return directories.has(url)
        ? { status: 207, body: '<D:resourcetype><D:collection/></D:resourcetype>' }
        : { status: 404 };
    }
    if (req.method === 'MKCOL') {
      directories.add(url);
      return { status: 201 };
    }
    if (req.method === 'MOVE') return { status: 201 };
    return { status: 405 };
  });
  try {
    const bridge = makeBridge(srv.baseUrl);
    await bridge.renameFile('C:\\Sync\\old.txt', 'C:\\Sync\\New\\old.txt');
    assert.deepEqual(srv.seen.map(({ method, url }) => [method, url]), [
      ['PROPFIND', '/New'], ['MKCOL', '/New'], ['MOVE', '/old.txt'],
    ]);
    assert.equal(srv.seen.at(-1).destination, `${srv.baseUrl}/New/old.txt`);
  } finally {
    await srv.close();
  }
});

test('upload-bridge: MKCOL 405 concorrente é aceito apenas após PROPFIND confirmar collection', async () => {
  const directories = new Set(['/']);
  let mkcolCalls = 0;
  const srv = await startServer((req) => {
    const url = decodeURIComponent(req.url);
    if (req.method === 'PROPFIND') {
      return directories.has(url)
        ? { status: 207, body: '<D:resourcetype><D:collection/></D:resourcetype>' }
        : { status: 404 };
    }
    if (req.method === 'MKCOL') {
      mkcolCalls++;
      directories.add(url); // another uploader creates it between PROPFIND and MKCOL
      return { status: 405 };
    }
    if (req.method === 'MOVE') return { status: 201 };
    return { status: 405 };
  });
  try {
    const bridge = makeBridge(srv.baseUrl);
    await bridge.renameFile('C:\\Sync\\old.txt', 'C:\\Sync\\New\\old.txt');
    assert.equal(mkcolCalls, 1);
    assert.deepEqual(srv.seen.map(({ method }) => method), ['PROPFIND', 'MKCOL', 'PROPFIND', 'MOVE']);
  } finally {
    await srv.close();
  }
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

test('upload-bridge envia o mtime do arquivo-fonte no header X-TeleVault-Source-Mtime-Ms', async () => {
  const srv = await startServer(() => ({ status: 201 }));
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'dated.txt');
    fs.writeFileSync(file, 'dated');
    const when = new Date(1700000000000);
    fs.utimesSync(file, when, when);
    const bridge = makeBridge(srv.baseUrl, { syncRootPath: dir });
    await bridge.uploadFile(file);
    assert.equal(srv.seen[0].sourceMtimeMs, '1700000000000');
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveIdleTimeoutMs: escala por faixa de tamanho e respeita override explícito', () => {
  assert.equal(resolveIdleTimeoutMs(undefined, undefined), IDLE_TIMEOUT_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, 0), IDLE_TIMEOUT_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, 1024), IDLE_TIMEOUT_SMALL_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, IDLE_TIMEOUT_SMALL_BYTES - 1), IDLE_TIMEOUT_SMALL_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, IDLE_TIMEOUT_SMALL_BYTES), IDLE_TIMEOUT_MEDIUM_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, IDLE_TIMEOUT_LARGE_BYTES - 1), IDLE_TIMEOUT_MEDIUM_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, IDLE_TIMEOUT_LARGE_BYTES), IDLE_TIMEOUT_LARGE_MS);
  assert.equal(resolveIdleTimeoutMs(undefined, IDLE_TIMEOUT_LARGE_BYTES * 2), IDLE_TIMEOUT_LARGE_MS);
  assert.equal(resolveIdleTimeoutMs(45_000, IDLE_TIMEOUT_LARGE_BYTES * 2), 45_000);
  assert.equal(resolveIdleTimeoutMs(0, IDLE_TIMEOUT_LARGE_BYTES), IDLE_TIMEOUT_LARGE_MS);
  assert.equal(resolveIdleTimeoutMs(Number.NaN, IDLE_TIMEOUT_SMALL_BYTES), IDLE_TIMEOUT_MEDIUM_MS);
});
