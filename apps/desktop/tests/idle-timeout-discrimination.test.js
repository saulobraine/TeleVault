'use strict';
/**
 * Discriminação determinística dos regimes do idle (fragilidade nomeada
 * pelo Watchtower no APPROVE §16): o teste B de
 * idle-timeout-diagnostic-onyx.test.js só passa hoje porque o
 * fs.ReadStream real entrega >=2 chunks ao tap antes do stall ser
 * imposto — com 1 chunk grosso o mesmo cenário cairia no backstop de
 * 60s por desenho do contrato b1370de (tap=1 não arma idle).
 *
 * Aqui a fonte é sintética e controlada por chunk: cada push é 1 chunk
 * do tap, sem corrida com o tamanho de bloco do fs nem com o buffer do
 * pipeline. Os dois regimes são provados deterministicamente:
 *
 *  B1: exatamente 1 chunk real e silêncio -> morre pelo BACKSTOP
 *      ('limite total'), nunca 'sem progresso'. backstop curto (500ms)
 *      para o teste não esperar o teto; idle=150ms provaria o ponto
 *      (se o idle armasse, morreria nele antes).
 *  B2: exatamente 2 chunks reais e silêncio -> morre pelo IDLE
 *      ('sem progresso ... idle timeout') bem antes do backstop (30s).
 *
 * Contrato (upload-bridge.ts:379-395): o idle arma SOMENTE no 2º chunk
 * do tap (chunk sustentado); drain só renova com tapChunks>=2. O
 * backstop (armCap, :341-346, armado em :372) cobre desde o início.
 *
 * TEMP + fakes only: loopback 127.0.0.1:0 real, server que nunca lê
 * (stall imposto pelo servidor, não pela fonte), perfil temporário.
 * Zero mudança de produto.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const IDLE_MS = 150;
const CHUNK = Buffer.alloc(8 * 1024, 0x62);

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-idle-discrim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Servidor que aceita a conexão e nunca lê o corpo (stall imposto). */
async function startStallingServer(t) {
  const server = http.createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function bridgeFor(baseUrl, dir, extra = {}) {
  return new CfApiRemoteBridge({
    syncRootPath: dir,
    baseUrl,
    token: 't',
    send: async () => ({ ok: true }),
    log: () => {},
    ...extra,
  });
}

function put(bridge, stream, totalBytes) {
  return bridge._send('PUT', '/part.bin', {
    stream,
    headers: { 'Content-Length': totalBytes },
    contentLength: totalBytes,
  });
}

/**
 * Fonte sintética: emite exatamente `emitChunks` chunks (1 push = 1 chunk
 * do tap, garantido pela implementação do Transform) e depois silencia
 * para sempre. Sem EOF: simula o stall pós-início.
 */
function fixedChunkStream(emitChunks) {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= emitChunks) return;
      sent++;
      this.push(CHUNK);
    },
  });
}

test('B1: exatamente 1 chunk real (tap=1) morre no backstop, nunca no idle', async (t) => {
  const dir = tmpDir(t);
  const baseUrl = await startStallingServer(t);
  const bridge = bridgeFor(baseUrl, dir, { idleTimeoutMs: IDLE_MS, backstopMs: 500 });
  const started = Date.now();
  await assert.rejects(
    () => put(bridge, fixedChunkStream(1), CHUNK.length * 4),
    (err) => {
      assert.match(err.message, /limite total de 500 ms/, `tap=1 deve cair no backstop: ${err.message}`);
      assert.doesNotMatch(err.message, /sem progresso/, 'idle nunca armou com tap=1');
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 500 && elapsed < 4000, `backstop disparou no teto (${elapsed}ms); se o idle armasse, morreria em ~${IDLE_MS}ms`);
});

test('B2: exatamente 2 chunks reais (tap>=2) morrem no idle, nao no backstop', async (t) => {
  const dir = tmpDir(t);
  const baseUrl = await startStallingServer(t);
  const bridge = bridgeFor(baseUrl, dir, { idleTimeoutMs: IDLE_MS, backstopMs: 30_000 });
  const started = Date.now();
  await assert.rejects(
    () => put(bridge, fixedChunkStream(2), CHUNK.length * 4),
    (err) => {
      assert.match(err.message, /sem progresso.*idle timeout/, err.message);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4000, `idle disparou logo após o stall (${elapsed}ms), não aos 30s do backstop`);
});
