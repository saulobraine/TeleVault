'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { handleUploadArquivos } = require('../src/main/ipc/upload-actions');

function makeFiles(t, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-upload-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return names.map((name) => {
    const localPath = path.join(dir, name);
    fs.writeFileSync(localPath, `payload-${name}`);
    return { localPath, remotePath: `/${name}` };
  });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('upload queue retries transient HTTP errors automatically and continues sibling files', async (t) => {
  const items = makeFiles(t, ['flaky.txt', 'healthy.txt']);
  let flakyAttempts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
      if (req.url === '/flaky.txt' && ++flakyAttempts === 1) { res.writeHead(503); res.end('temporary'); return; }
      res.writeHead(201); res.end();
    });
  });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await handleUploadArquivos({ engine: {
    vaultStatus: () => 'desbloqueado', server: { port, token: 'retry-token' },
    config: { transfersSimultaneas: 2, uploadRetryBaseDelayMs: 1 },
  } }, items);

  assert.equal(flakyAttempts, 2, 'transient failure should be retried once');
  assert.deepEqual(result, { ok: true, uploaded: 2, failed: [], errors: [] });
});

test('upload queue does not retry permanent HTTP errors and reports only the failed item', async (t) => {
  const items = makeFiles(t, ['bad.txt', 'good.txt']);
  let badAttempts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
      if (req.url === '/bad.txt') { badAttempts++; res.writeHead(403); res.end('forbidden'); return; }
      res.writeHead(201); res.end();
    });
  });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await handleUploadArquivos({ engine: {
    vaultStatus: () => 'desbloqueado', server: { port, token: 'retry-token' },
    config: { transfersSimultaneas: 2, uploadRetryBaseDelayMs: 1 },
  } }, items);

  assert.equal(badAttempts, 1, 'permanent 4xx errors must not be retried');
  assert.equal(result.ok, false);
  assert.equal(result.uploaded, 1);
  assert.deepEqual(result.failed, ['/bad.txt']);
  assert.match(result.errors[0], /HTTP 403/);
});
