'use strict';

/**
 * ServerClose drain contract (veredito Onyx, nota ServerClose-Contrato-Onyx-2026-12-10).
 *
 * F1 (closeAllConnections incondicional) foi REPROVADO pela letra: aborta GET
 * legitimo em voo. O contrato correto:
 *  1. parar de aceitar conexoes novas (server.close());
 *  2. closeIdleConnections() imediato — keep-alive ocioso nao segura o shutdown;
 *  3. aguardar downloads/uploads em voo ate timeout bounded nomeado (default
 *     5000ms, configuravel via close({ drainTimeoutMs }) / opcao do servidor);
 *  4. so entao closeAllConnections() nos restantes, com log nomeado do n
 *     restantes abortados — visivel ao cliente como erro de conexao encerrada.
 *
 * TEMP + fakes: DriveServer real em loopback com storage.readRange ritmado.
 * Sem rede externa, sem espera multi-segundo (drain curto injetado).
 *
 *  A keep-alive ocioso: close() resolve < 5s sem esperar o keepAliveTimeout (30s).
 *  B download em voo completa dentro do drain: nao e abortado, bytes integrais.
 *  C download que excede o drain: aborta com erro nomeado visivel ao cliente
 *     e log com o n de conexoes abortadas.
 *  E PUT em voo que excede o drain (porte do cenario server-close-inflight
 *     do idle-onyx, APPROVE Watchtower R2): erro visivel ao cliente, sem
 *     onTransferComplete fantasma, sem indexar o arquivo.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav/server.js');
const { IndexStore } = require('../src/index-store.js');

const TOKEN = 'drain-test-token';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-drain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Fake storage whose readRange yields `chunk` every `intervalMs`, `chunks`
 * times, then ends. A generator keeps the download "in flight" deterministically.
 */
function pacedStorage({ chunks = 10, size = 1024, intervalMs = 60 } = {}) {
  let started = 0;
  return {
    get started() { return started; },
    async *readRange() {
      started++;
      for (let i = 0; i < chunks; i++) {
        await new Promise((r) => setTimeout(r, intervalMs));
        yield Buffer.alloc(size, 0x61);
      }
    },
  };
}

function fileNode(size) {
  return {
    path: '/big.bin',
    name: 'big.bin',
    type: 'file',
    size,
    mtime: Date.now(),
    ctime: Date.now(),
    parts: [{ msgId: 1, size, encSize: size, chat: { type: 'channel', id: 7 }, dono: true }],
  };
}

function makeServer(t, storage, extra = {}, total = 10 * 1024) {
  const logs = [];
  const server = new DriveServer({
    index: { get: (p) => (p === '/big.bin' ? fileNode(total) : null), usedTags: () => new Set() },
    storage,
    tmpDir: path.join(tmpDir(t), 'tmp'),
    token: TOKEN,
    log: (...args) => logs.push(args.map(String).join(' ')),
    ...extra,
  });
  t.after(async () => { await server.close({ drainTimeoutMs: 10 }).catch(() => {}); });
  return { server, logs };
}

function get(port, { agent } = {}) {
  return new Promise((resolve) => {
    let body = 0;
    let error = null;
    let status = 0;
    let settled = false;
    const done = (complete) => {
      if (settled) return;
      settled = true;
      resolve({ body, error, status, complete });
    };
    const req = http.get(
      { host: '127.0.0.1', port, path: `/big.bin`, headers: { Authorization: `Bearer ${TOKEN}` }, agent },
      (res) => {
        status = res.statusCode;
        res.on('data', (c) => { body += c.length; });
        res.on('end', () => done(res.complete));
        // Abort pos-drain chega como erro no response, nao so no request.
        res.on('error', (e) => { error = e; done(false); });
        res.on('aborted', () => { error = error || new Error('aborted'); done(false); });
        res.resume();
      },
    );
    req.on('error', (e) => { error = e; done(false); });
  });
}

async function waitFor(cond, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
}

test('A: keep-alive ocioso nao segura o close — resolve bem antes do keepAliveTimeout', async (t) => {
  const { server } = makeServer(t, pacedStorage({ chunks: 10, size: 1024, intervalMs: 5 }));
  await server.start(0);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());

  // Um GET completo deixa o socket em keep-alive ocioso no pool do agente.
  const first = await get(server.port, { agent });
  assert.equal(first.status, 200);
  assert.equal(first.complete, true);
  assert.equal(first.body, 10 * 1024, 'fake entrega exatamente o tamanho declarado');

  const startedAt = Date.now();
  await server.close();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5000, `close() resolveu em ${elapsed}ms com keep-alive ocioso (< 5000)`);
  assert.ok(elapsed < 2000, `close() nao esperou o keepAliveTimeout de 30s (levou ${elapsed}ms)`);
});

test('B: download em voo completa dentro do drain — nao e abortado, bytes integrais', async (t) => {
  const storage = pacedStorage({ chunks: 12, size: 1024, intervalMs: 60 }); // ~720ms em voo
  const { server } = makeServer(t, storage, {}, 12 * 1024);
  await server.start(0);

  const download = get(server.port);
  assert.ok(await waitFor(() => storage.started >= 1 && server.active.size >= 1), 'download entrou em voo');

  const startedAt = Date.now();
  await server.close(); // drain default configuravel; aqui o voo cabe folgado
  const closeMs = Date.now() - startedAt;

  const result = await download;
  assert.equal(result.status, 200);
  assert.equal(result.error, null, 'nenhum erro de conexao no cliente');
  assert.equal(result.complete, true, 'resposta completa, nao truncada');
  assert.equal(result.body, 12 * 1024, 'bytes integrais do download em voo');
  assert.ok(closeMs < 5000, `close() dentro do teto de 5s (${closeMs}ms)`);
});

test('C: download que excede o drain aborta com erro nomeado visivel ao cliente', async (t) => {
  const storage = pacedStorage({ chunks: 100, size: 1024, intervalMs: 100 }); // ~10s em voo
  const { server, logs } = makeServer(t, storage);
  await server.start(0);

  const download = get(server.port);
  assert.ok(await waitFor(() => storage.started >= 1 && server.active.size >= 1), 'download entrou em voo');

  const startedAt = Date.now();
  await server.close({ drainTimeoutMs: 200 });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5000, `close() bounded mesmo com voo pendurado (${elapsed}ms)`);
  assert.ok(elapsed >= 150, `close() aguardou o drain antes de abortar (${elapsed}ms)`);

  const result = await download;
  assert.ok(result.error, 'cliente ve erro de conexao encerrada');
  assert.equal(result.complete, false, 'resposta truncada pelo abort nomeado');
  assert.ok(result.body < 100 * 1024, 'nao entregou o arquivo inteiro');

  const abortLog = logs.find((l) => /abortad/i.test(l) && /drain/i.test(l));
  assert.ok(abortLog, `log nomeado do abort pos-drain (logs: ${JSON.stringify(logs)})`);
  assert.match(abortLog, /\b1\b/, 'log nomeia o n de conexoes restantes abortadas');
});

test('D: drainTimeoutMs de construcao vale quando close() e chamado sem opcao', async (t) => {
  const storage = pacedStorage({ chunks: 100, size: 1024, intervalMs: 100 });
  const { server, logs } = makeServer(t, storage, { closeDrainTimeoutMs: 200 });
  await server.start(0);

  const download = get(server.port);
  assert.ok(await waitFor(() => storage.started >= 1 && server.active.size >= 1), 'download entrou em voo');

  const startedAt = Date.now();
  await server.close();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5000, `close() bounded pela opcao de construcao (${elapsed}ms)`);
  assert.ok(elapsed >= 150, `aguardou o drain configurado (${elapsed}ms)`);

  const result = await download;
  assert.ok(result.error, 'cliente ve o abort');
  assert.ok(logs.some((l) => /abortad/i.test(l) && /drain/i.test(l)), 'abort nomeado em log');
});

/**
 * E (porte Watchtower R2): PUT em voo + drain curto aborta sem fantasma.
 * uploadFile pendura ate o cancelamento (res 'close' -> triggerAbort);
 * o handlePut so commita (putFile) e emite onTransferComplete depois do
 * upload de partes — abort no shutdown nao pode indexar nem concluir.
 */
test('E: PUT em voo que excede o drain aborta sem onTransferComplete fantasma nem indexacao', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-drain-put-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const index = new IndexStore(path.join(dir, 'indice.json'));

  let uploadStarted = 0;
  const storage = {
    async *readRange() {},
    uploadFile(localPath, name, caption, onProgress, ref, isCancelled) {
      uploadStarted++;
      return new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          if (typeof isCancelled === 'function' && isCancelled()) {
            clearInterval(poll);
            reject(Object.assign(new Error('cancelado pelo cliente'), { code: 'ECONNABORTED' }));
          }
        }, 10);
        poll.unref?.();
      });
    },
    async deleteMessages() {},
  };

  const logs = [];
  const completed = [];
  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: TOKEN,
    log: (...args) => logs.push(args.map(String).join(' ')),
    onTransferComplete: (ev) => completed.push(ev),
    getMasterKey: () => Buffer.alloc(32, 9),
    getVaultEpoch: () => 1,
  });
  t.after(async () => { await server.close({ drainTimeoutMs: 10 }).catch(() => {}); });
  await server.start(0);

  let putError = null;
  let putStatus = 0;
  let putSettled = false;
  const putDone = new Promise((resolve) => {
    const settle = () => {
      if (putSettled) return;
      putSettled = true;
      resolve();
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        path: '/up.bin',
        method: 'PUT',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Length': String(1024) },
      },
      (res) => {
        putStatus = res.statusCode;
        res.resume();
        res.on('end', settle);
        res.on('error', (e) => { putError = putError || e; settle(); });
        res.on('aborted', () => { putError = putError || new Error('aborted'); settle(); });
      },
    );
    req.on('error', (e) => { putError = e; settle(); });
    req.end(Buffer.alloc(1024, 0x61));
  });

  assert.ok(
    await waitFor(() => uploadStarted >= 1 && server.active.size >= 1),
    'PUT entrou em voo (parte em uploadFile pendurado)',
  );

  const startedAt = Date.now();
  await server.close({ drainTimeoutMs: 200 });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5000, `close() bounded com PUT pendurado (${elapsed}ms)`);
  assert.ok(elapsed >= 150, `close() aguardou o drain antes de abortar (${elapsed}ms)`);

  await Promise.race([putDone, new Promise((r) => setTimeout(r, 3000))]);
  assert.ok(putError, `cliente PUT ve erro de conexao encerrada (status=${putStatus})`);
  assert.equal(putStatus, 0, 'nenhum status HTTP de sucesso/commit chegou ao cliente');

  // O handler observa o socket derrubado e limpa o tracker via finally.
  assert.ok(await waitFor(() => server.active.size === 0), 'tracker do PUT liberado apos shutdown');
  assert.equal(completed.length, 0, 'sem onTransferComplete fantasma no shutdown');
  assert.equal(index.get('/up.bin') ?? undefined, undefined, 'PUT abortado no shutdown nao indexa o arquivo');
  assert.ok(
    logs.some((l) => /abortad/i.test(l) && /drain/i.test(l)),
    `abort pos-drain nomeado em log (logs: ${JSON.stringify(logs)})`,
  );
});
