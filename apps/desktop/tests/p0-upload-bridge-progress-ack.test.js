'use strict';
// Fase Logs-2 item 1 (BLOCKER): o idle do upload-bridge media forward
// contínuo no socket. Com fila de pool (acquireCrypto/acquireSendSlot), um
// PUT grande ficava >120s sem o bridge ver progresso e o SYNC do Explorer
// matava trabalho vivo no meio da parte lógica.
// Desenho mínimo seguro: o servidor emite ack de progresso por parte
// lógica concluída (header Expect: 100-continue não serve em Node sem
// handler — usamos comentário HTTP via res.write de chunk de progresso
// ANTES da resposta final, só quando o cliente pede Expect: 100-continue
// de verdade. Não: o desenho implementado é header de resposta iniciado
// cedo + res.write de ack JSON por parte, com Content-Type de progresso).
// Aqui provamos o contrato do bridge: servidor que emite acks com pausa
// > idle entre partes NÃO cancela; sem ack e sem bytes, cancela nomeado
// [put-bridge] idle-timeout com waitMs e lastProgress.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const http = require('node:http');

const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

function chunkStream(totalChunks, intervalMs) {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= totalChunks) { this.push(null); return; }
      sent++;
      const chunk = Buffer.alloc(1024, 65);
      setTimeout(() => this.push(chunk), intervalMs);
    },
  });
}

test('idle: servidor que emite ack por parte logica mantem o PUT vivo alem de 1 janela idle', async (t) => {
  const logs = [];
  // Servidor tipo DriveServer real: fila/cripto ANTES de abrir a resposta de
  // verdade, mas com Expect: 100-continue emite ack periódico por parte lógica.
  // O corpo chega em rajada (tap sustenta 2 chunks e arma o idle); depois o
  // servidor fica >idle sem drenar — só os acks mantêm o PUT vivo.
  const srv = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(201, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    // Ack periódico enquanto processa (equivalente ao writeHead(100)+progress do server real).
    let n = 0;
    const ackTimer = setInterval(() => {
      if (!res.headersSent) res.writeHead(100, { 'X-TeleVault-Progress': `part:${n++}` });
    }, 50);
    req.on('close', () => clearInterval(ackTimer));
    res.on('close', () => clearInterval(ackTimer));
  });
  t.after(async () => { await srv.close(); });

  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: srv.baseUrl,
    token: 't',
    send: async () => ({ ok: true }),
    log: (...a) => logs.push(a.join(' ')),
    idleTimeoutMs: 120,
    backstopMs: 5000,
  });

  // Corpo em rajada de 3 chunks (arma o idle), depois silêncio do cliente por
  // ~600ms enquanto o servidor processa — vários idles — coberto só pelos acks.
  let sent = 0;
  const stream = new Readable({
    read() {
      if (sent < 3) { sent++; this.push(Buffer.alloc(8192, 66)); return; }
      if (sent === 3) { sent++; setTimeout(() => this.push(null), 600); }
    },
  });
  const result = await bridge._send('PUT', '/file.bin', {
    stream,
    headers: { 'Content-Length': String(3 * 8192) },
    contentLength: 3 * 8192,
  });
  assert.ok(result.status >= 200 && result.status < 300, `status=${result.status} body=${result.body}`);
  assert.equal(logs.some((l) => /idle-timeout/.test(l)), false, 'ack mantem vivo: sem idle-timeout');
});

test('idle: sem ack e sem bytes apos chunk sustentado cancela nomeado com waitMs/lastProgress', async (t) => {
  const logs = [];
  // Servidor mudo: nunca responde progresso nem fim.
  const srv = await startServer((req, _res) => {
    req.resume();
    req.on('end', () => {});
  });
  t.after(async () => { await srv.close(); });

  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: srv.baseUrl,
    token: 't',
    send: async () => ({ ok: true }),
    log: (...a) => logs.push(a.join(' ')),
    idleTimeoutMs: 150,
    backstopMs: 5000,
  });

  await assert.rejects(
    () => bridge._send('PUT', '/morto.bin', {
      stream: chunkStream(3, 10),
      headers: { 'Content-Length': String(3 * 1024) },
      contentLength: 3 * 1024,
    }),
    (err) => {
      assert.match(err.message, /idle timeout|sem progresso/);
      return true;
    },
  );
  const named = logs.join('\n');
  assert.match(named, /\[put-bridge\] idle-timeout/, 'log nomeado do idle');
  assert.match(named, /path=\/morto\.bin/, 'path no log');
  assert.match(named, /waitMs=/, 'waitMs no log');
  assert.match(named, /lastProgress=/, 'lastProgress no log');
});

test('idle: contrato pre-1o-chunk preservado (silencio total cai no backstop, nao no idle)', async (t) => {
  const srv = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.writeHead(204); res.end(); });
  });
  t.after(async () => { await srv.close(); });
  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: srv.baseUrl,
    token: 't',
    send: async () => ({ ok: true }),
    log: () => {},
    idleTimeoutMs: 150,
    backstopMs: 600,
  });
  const silent = new Readable({ read() {} });
  await assert.rejects(
    () => bridge._send('PUT', '/never.bin', { stream: silent, headers: { 'Content-Length': '4096' }, contentLength: 4096 }),
    (err) => {
      assert.match(err.message, /limite total/);
      assert.doesNotMatch(err.message, /sem progresso/);
      return true;
    },
  );
});
