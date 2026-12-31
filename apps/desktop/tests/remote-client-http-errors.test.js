'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { WebDavLocalSyncRemoteClient } = require('../src/local-sync/remote-client');
const { isTransientUploadServerError } = require('../src/webdav/put-upload');

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try { await run(port); } finally { await new Promise((resolve) => server.close(resolve)); }
}

function client(port) {
  return new WebDavLocalSyncRemoteClient({ getEndpoint: () => ({ port, token: 'test' }), listIndexNodes: () => [] });
}

test('HTTP 500 retorna status estruturado e respeita Retry-After', async () => {
  await withServer((req, res) => {
    if (req.method === 'MKCOL') { res.writeHead(405); res.end(); return; }
    res.writeHead(500, { 'Retry-After': '2' });
    res.end('temporário');
  }, async (port) => {
    const target = path.join(os.tmpdir(), `tv-http-${process.pid}.txt`);
    await fs.writeFile(target, 'x');
    try {
      await assert.rejects(client(port).uploadFile('/Computadores/TEST/Root/a.txt', target, 1, 1), (error) => {
        assert.equal(error.statusCode, 500, error.stack);
        assert.equal(error.retryAfterMs, 2000);
        return true;
      });
    } finally {
      await fs.rm(target, { force: true });
    }
  });
});

test('falhas HTTP 5xx do Telegram são classificadas para retry automático, sem estacionar a parte', () => {
  assert.equal(isTransientUploadServerError({ statusCode: 500 }), true);
  assert.equal(isTransientUploadServerError({ code: '502' }), true);
  assert.equal(isTransientUploadServerError({ errorMessage: 'INTERNAL_SERVER_ERROR' }), true);
  assert.equal(isTransientUploadServerError({ statusCode: 404 }), false);
  assert.equal(isTransientUploadServerError({ statusCode: 500, isMediaCommitAmbiguous: true }), false);
  assert.equal(isTransientUploadServerError({ statusCode: 500, code: 'EUPLOADOWNERUNAVAILABLE' }), false);
});

test('download incompleto não substitui arquivo existente e remove temporário', async () => {
  await withServer((_req, res) => { res.writeHead(200); res.end('abc'); }, async (port) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-download-'));
    const target = path.join(dir, 'a.bin');
    await fs.writeFile(target, 'original');
    try {
      await assert.rejects(client(port).downloadFile('/Computadores/TEST/Root/a.bin', target, 2000, 10), /Download incompleto/);
      assert.equal(await fs.readFile(target, 'utf8'), 'original');
      assert.deepEqual((await fs.readdir(dir)), ['a.bin']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
