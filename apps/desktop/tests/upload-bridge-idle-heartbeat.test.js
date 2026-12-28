'use strict';
// Regressões do parser/idle do CfApi upload bridge:
// - frame de erro/conflito partido entre chunks ou sem '\n' final nunca vira sucesso;
// - bytes parciais de um frame já renovam o idle (servidor vivo);
// - ausência total de progresso/ack/frame ainda derruba pelo idle nomeado.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function bridgeFor(baseUrl, extra = {}) {
  return new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    ...extra,
  });
}

function burstStream(chunks, totalBytes) {
  let index = 0;
  return new Readable({
    read() {
      if (index < chunks.length) {
        const chunk = chunks[index++];
        this.push(chunk);
        return;
      }
      this.push(null);
    },
  });
}

test('frames de erro/conflito continuam rejeitando', async (t) => {
  const body = Buffer.alloc(3 * 8192, 0x62);
  const put = (bridge, path) => bridge._send('PUT', path, {
    stream: burstStream([body.subarray(0, 8192), body.subarray(8192, 16384), body.subarray(16384)], body.length),
    headers: { 'Content-Length': String(body.length) },
    contentLength: body.length,
  });

  // Erro sem '\n' final: antes virava sucesso porque a cauda não era drenada no end.
  const baseError = await startServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-TeleVault-Progress-Stream': '1' });
      res.write(': progress part:0/1\n');
      res.end(': progress error falha-final-sem-newline');
    });
  });
  await assert.rejects(
    () => put(bridgeFor(baseError, { idleTimeoutMs: 500, backstopMs: 5000 }), '/erro-cauda.bin'),
    (error) => {
      assert.match(error.message, /falha-final-sem-newline/, error.message);
      return true;
    },
  );

  // Conflito partido entre chunks (com '\n') continua rejeitando com o code tipado.
  const baseSplitConflict = await startServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-TeleVault-Progress-Stream': '1' });
      res.write(': progress part:0/1\n: progress con');
      setTimeout(() => res.end('flict\n'), 15);
    });
  });
  await assert.rejects(
    () => put(bridgeFor(baseSplitConflict, { idleTimeoutMs: 500, backstopMs: 5000 }), '/conflito-split.bin'),
    (error) => {
      assert.equal(error.code, 'EINDEXVERSIONCONFLICT');
      return true;
    },
  );

  // Conflito sem '\n' final também nunca pode resolver como sucesso.
  const baseTailConflict = await startServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-TeleVault-Progress-Stream': '1' });
      res.end(': progress conflict');
    });
  });
  await assert.rejects(
    () => put(bridgeFor(baseTailConflict, { idleTimeoutMs: 500, backstopMs: 5000 }), '/conflito-cauda.bin'),
    (error) => {
      assert.equal(error.code, 'EINDEXVERSIONCONFLICT');
      return true;
    },
  );
});

test('frames parciais de progresso renovam o idle entre chunks', async (t) => {
  const body = Buffer.alloc(3 * 8192, 0x63);
  const baseUrl = await startServer(t, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-TeleVault-Progress-Stream': '1' });
      const pieces = [': progress ', 'sending part:0/1 ', 'pct:50', ' ', 'ok\n'];
      let index = 0;
      const timer = setInterval(() => {
        if (index < pieces.length) {
          res.write(pieces[index++]);
          return;
        }
        clearInterval(timer);
        res.end();
      }, 70);
    });
  });
  const bridge = bridgeFor(baseUrl, { idleTimeoutMs: 150, backstopMs: 5000 });
  const result = await bridge._send('PUT', '/parcial.bin', {
    stream: burstStream([body.subarray(0, 8192), body.subarray(8192, 16384), body.subarray(16384)], body.length),
    headers: { 'Content-Length': String(body.length) },
    contentLength: body.length,
  });
  assert.equal(result.status, 200);
});
