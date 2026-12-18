'use strict';
// Regression: one failed item must not discard successful siblings or stop
// the rest of the batch. Each transient item gets bounded automatic retries.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { handleUploadArquivos } = require('../src/main/ipc/upload-actions');

function setupFiles(t, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p0h4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return names.map((name) => {
    const localPath = path.join(dir, name);
    fs.writeFileSync(localPath, `payload-${name}`);
    return { localPath, remotePath: `/${name}` };
  });
}

test('H4: falha de um item nao cancela irmaos; retry bounded preserva agregado', async (t) => {
  const items = setupFiles(t, ['a.txt', 'b.txt', 'c.txt']);
  const attempts = new Map();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method !== 'PUT') { res.writeHead(201); res.end(); return; }
      attempts.set(req.url, (attempts.get(req.url) || 0) + 1);
      if (req.url === '/a.txt') { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(201); res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const result = await handleUploadArquivos({ engine: {
    vaultStatus: () => 'desbloqueado', server: { port, token: 'tok-h4' },
    config: { transfersSimultaneas: 3 },
  } }, items);

  assert.equal(result.ok, false);
  assert.equal(result.uploaded, 2);
  assert.deepEqual(result.failed, ['/a.txt']);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /a\.txt|500/);
  assert.equal(attempts.get('/a.txt'), 3, 'transient failure stops at the configured attempt ceiling');
  assert.equal(attempts.get('/b.txt'), 1);
  assert.equal(attempts.get('/c.txt'), 1);
});

test('H4: sucesso total mantem o contrato {ok:true, uploaded:N}', async (t) => {
  const items = setupFiles(t, ['x.txt', 'y.txt']);
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(201); res.end(); }); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await handleUploadArquivos(
    { engine: { vaultStatus: () => 'desbloqueado', server: { port: server.address().port, token: 'tok-h4b' } } }, items,
  );
  assert.equal(result.ok, true);
  assert.equal(result.uploaded, 2);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.errors, []);
});

test('H4: erro de validacao pre-voo continua lancando (contrato atual)', async (t) => {
  const items = setupFiles(t, ['ok.txt']);
  await assert.rejects(handleUploadArquivos(
    { engine: { vaultStatus: () => 'bloqueado', server: { port: 1234, token: 't' } } }, items,
  ), /cofre|bloqueado/i);
});
