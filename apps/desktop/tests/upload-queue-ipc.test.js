'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { handleUploadArquivos } = require('../src/main/ipc/upload-actions');

test('uploadArquivos valida entrada, rejeita path traversal e cofre bloqueado', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-upload-val-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const localFile = path.join(dir, 'sample.txt');
  fs.writeFileSync(localFile, 'hello');

  await assert.rejects(
    () => handleUploadArquivos({ engine: { vaultStatus: () => 'bloqueado', server: { port: 1234, token: 't' } } }, [
      { localPath: localFile, remotePath: '/sample.txt' },
    ]),
    /cofre|bloqueado/i,
  );

  await assert.rejects(
    () => handleUploadArquivos({ engine: { vaultStatus: () => 'desbloqueado', server: { port: 1234, token: 't' } } }, [
      { localPath: localFile, remotePath: '/../escape.txt' },
    ]),
    /inválido|fora|segmento/i,
  );

  await assert.rejects(
    () => handleUploadArquivos({ engine: { vaultStatus: () => 'desbloqueado', server: { port: 1234, token: 't' } } }, [
      { localPath: path.join(dir, 'missing.txt'), remotePath: '/missing.txt' },
    ]),
    /não encontrado|inexistente/i,
  );
});

test('uploadArquivos envia arquivo real via MKCOL + PUT no DriveServer loopback com Bearer token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-upload-put-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const localFile = path.join(dir, 'nota.txt');
  fs.writeFileSync(localFile, 'conteudo-cifrado-webdav');

  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(req.method === 'MKCOL' ? 201 : 201);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const port = server.address().port;
  const result = await handleUploadArquivos(
    { engine: { vaultStatus: () => 'desbloqueado', server: { port, token: 'secret-tok' } } },
    [{ localPath: localFile, remotePath: '/Pasta/Sub/nota.txt' }],
  );

  assert.equal(result.ok, true);
  assert.equal(result.uploaded, 1);
  assert.deepEqual(
    requests.map((r) => [r.method, r.url, r.auth]),
    [
      ['MKCOL', '/Pasta', 'Bearer secret-tok'],
      ['MKCOL', '/Pasta/Sub', 'Bearer secret-tok'],
      ['PUT', '/Pasta/Sub/nota.txt', 'Bearer secret-tok'],
    ],
  );
  assert.equal(requests[2].body, 'conteudo-cifrado-webdav');
});

test('preload e files-view conectam uploadArquivos e getPathForFile', () => {
  const desktopRoot = path.join(__dirname, '..');
  const preloadSrc = fs.readFileSync(path.join(desktopRoot, 'preload.ts'), 'utf8');
  const filesViewSrc = fs.readFileSync(path.join(desktopRoot, 'renderer', 'modules', 'files-view.ts'), 'utf8');
  const ipcHandlersSrc = fs.readFileSync(path.join(desktopRoot, 'src', 'main', 'ipc', 'ipc-handlers.ts'), 'utf8');

  assert.match(preloadSrc, /'uploadArquivos'/);
  assert.match(preloadSrc, /getPathForFile/);
  assert.match(preloadSrc, /webUtils/);
  assert.match(ipcHandlersSrc, /register\('uploadArquivos'/);
  assert.match(filesViewSrc, /'uploadArquivos'/);
  assert.match(filesViewSrc, /getPathForFile/);
});

test('uploadArquivos respeita transfersSimultaneas em paralelo sem duplicar MKCOL para pasta compartilhada', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-upload-conc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const items = [];
  for (let i = 0; i < 6; i++) {
    const localPath = path.join(dir, `f-${i}.txt`);
    fs.writeFileSync(localPath, `payload-${i}`);
    items.push({ localPath, remotePath: `/Shared/f-${i}.txt` });
  }

  let mkcolCount = 0;
  let activePuts = 0;
  let peakPuts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'MKCOL') {
        mkcolCount++;
        setTimeout(() => { res.writeHead(201); res.end(); }, 10);
        return;
      }
      activePuts++;
      if (activePuts > peakPuts) peakPuts = activePuts;
      setTimeout(() => {
        activePuts--;
        res.writeHead(201);
        res.end();
      }, 35);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const port = server.address().port;
  const result = await handleUploadArquivos(
    {
      engine: {
        vaultStatus: () => 'desbloqueado',
        server: { port, token: 'tok-conc' },
        config: { transfersSimultaneas: 6 },
      },
    },
    items,
  );

  assert.equal(result.ok, true);
  assert.equal(result.uploaded, 6);
  assert.equal(mkcolCount, 1, 'MKCOL for /Shared must execute only once across concurrent workers');
  assert.ok(peakPuts >= 4, `expected concurrent PUTs >= 4 with transfersSimultaneas=6, got ${peakPuts}`);
});
