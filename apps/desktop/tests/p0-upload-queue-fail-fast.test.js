'use strict';
// Fase 3, H4: handleUploadArquivos usava Promise.all sobre workers; o
// primeiro erro rejeitava o invoke no renderer mas os PUTs irmãos seguiam
// até o fim SEM registro — arquivo subia sem feedback e o modal ficava
// preso esperando. Correção mínima sem tocar o contrato IPC/preload:
// cancelamento cooperativo entre irmãos (flag compartilhada: o primeiro
// erro impede os próximos itens; PUTs em voo dos irmãos são destruídos via
// AbortController por item) + agregação { uploaded, failed[], errors[] }.
// Contrato de sucesso intacto: { ok:true, uploaded:N }.
// Com falha: { ok:false, uploaded, failed, errors } SEM lançar — o
// renderer decide o toast; hoje ele lê uploaded e mostra parcial.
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

test('H4: falha no 1o PUT cancela os irmaos em voo e agrega o resultado', async (t) => {
  const items = setupFiles(t, ['a.txt', 'b.txt', 'c.txt']);
  const putUrls = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'PUT') putUrls.push(req.url);
    if (req.url === '/a.txt') {
      res.writeHead(500); res.end('boom'); // falha imediata
      return;
    }
    // PUTs irmãos demoram: devem ser abortados pelo cancelamento cooperativo
    const timer = setTimeout(() => { res.writeHead(201); res.end(); }, 400);
    req.on('close', () => clearTimeout(timer));
    req.resume();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const started = Date.now();
  const result = await handleUploadArquivos(
    {
      engine: {
        vaultStatus: () => 'desbloqueado',
        server: { port, token: 'tok-h4' },
        config: { transfersSimultaneas: 3 },
      },
    },
    items,
  );
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.uploaded, 0);
  assert.deepEqual(result.failed, ['/a.txt'], 'so a causa-raiz entra em failed; irmaos abortados nao sao falha');
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /a\.txt|500/);
  assert.ok(elapsed < 350, `cancelamento cooperativo deve encerrar cedo; levou ${elapsed}ms`);
  assert.ok(putUrls.includes('/a.txt'));
});

test('H4: sucesso total mantem o contrato {ok:true, uploaded:N}', async (t) => {
  const items = setupFiles(t, ['x.txt', 'y.txt']);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(201); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const result = await handleUploadArquivos(
    { engine: { vaultStatus: () => 'desbloqueado', server: { port, token: 'tok-h4b' } } },
    items,
  );

  assert.equal(result.ok, true);
  assert.equal(result.uploaded, 2);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.errors, []);
});

test('H4: erro de validacao pre-voo continua lancando (contrato atual)', async (t) => {
  const items = setupFiles(t, ['ok.txt']);
  await assert.rejects(
    handleUploadArquivos(
      { engine: { vaultStatus: () => 'bloqueado', server: { port: 1234, token: 't' } } },
      items,
    ),
    /cofre|bloqueado/i,
  );
});
