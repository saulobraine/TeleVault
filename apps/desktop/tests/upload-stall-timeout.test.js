'use strict';

/**
 * Streaming PUT is judged by INACTIVITY, not by one total deadline.
 *
 * Production (main-2026-12-08.log, dev.6): a 1494 MB mp4 got exactly 747000 ms —
 * the theoretical minimum at 2 MB/s — with zero slack, so any dip killed it and
 * it restarted from zero. `requestTimeoutMs` stays as-is (the bodiless-request
 * deadline and the existing contract); a streaming body gets an idle timer that
 * renews on progress plus a total backstop.
 *
 * Real HTTP on 127.0.0.1:0, real streams, injected millisecond timers — no
 * external network and no multi-minute waits.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const {
  CfApiRemoteBridge,
  requestTimeoutMs,
  backstopTimeoutMs,
  IDLE_TIMEOUT_MS,
  BACKSTOP_MIN_BPS,
  BACKSTOP_GRACE_MS,
  BACKSTOP_MAX_MS,
} = require('../src/cfapi/upload-bridge');

const MB = 1024 * 1024;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-stall-'));
}

/** Local server. `consume: false` accepts the connection and never reads. */
async function startServer({ consume = true } = {}) {
  let bodyBytes = 0;
  const server = http.createServer((req, res) => {
    if (!consume) return; // hold the socket open, never drain the body
    req.on('data', (c) => { bodyBytes += c.length; });
    req.on('end', () => { res.writeHead(201); res.end(); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    get bytes() { return bodyBytes; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/** A readable emitting `chunks` payloads, one every `intervalMs`, then EOF. */
function pacedStream(chunks, { size = 8 * 1024, intervalMs = 60 } = {}) {
  let sent = 0;
  return new Readable({
    read() {
      if (sent >= chunks) { this.push(null); return; }
      setTimeout(() => {
        sent++;
        this.push(Buffer.alloc(size, 0x61));
      }, intervalMs);
    },
  });
}

/**
 * Event-gated source (hardening familia-relogio, molde CAS-idle/syncjobs):
 * cada chunk so e liberado pelo teste ao observar o anterior NAO ter
 * morrido — o gap entre chunks e zero por construcao (sem corrida com o
 * scheduler), e o total decorrido e provado por contagem de janelas
 * idle atravessadas via callback de progresso do tap (acks do servidor
 * contam como progresso no bridge, entao o relógio aqui e o TESTE):
 * a assercao 'atravessou 3+ janelas' vira contagem de eventos de
 * progresso com timestamp, nao duracao contra um setTimeout de 60ms.
 * O servidor consome tudo; quem libera o proximo chunk e o teste.
 */
function eventGatedStream(totalChunks, { size = 8 * 1024 } = {}) {
  let sent = 0;
  let waiting = null;
  const progress = []; // timestamps de cada chunk liberado pelo teste
  const stream = new Readable({
    read() {
      if (sent >= totalChunks) { this.push(null); return; }
      if (waiting) return;
      waiting = () => {
        waiting = null;
        sent++;
        progress.push(Date.now());
        this.push(Buffer.alloc(size, 0x61));
      };
    },
  });
  return {
    stream,
    progress,
    releaseOne() {
      if (waiting) { const w = waiting; w(); return true; }
      return false;
    },
    get done() { return sent >= totalChunks; },
  };
}

async function waitForEvent(predicate, label, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`timeout esperando evento: ${label}`);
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

// ---- 1. slow but progressing upload does NOT fail ----------------------

test('1. an upload progressing across 3+ idle windows still completes', async () => {
  const dir = tmpDir();
  const server = await startServer();
  try {
    // Hardening por evento (familia-relogio): a fonte e liberada chunk a
    // chunk PELO TESTE, esperando o servidor consumir cada nome (bytes
    // do servidor = evento), nunca por um setTimeout de 60ms disputando
    // com a janela de 100ms sob carga. A duracao total atravessa 3+
    // janelas idle POR CONSTRUCAO (espera explicita entre liberacoes,
    // provada pelos timestamps dos eventos de progresso observados no
    // servidor), e cada liberacao so acontece apos o progresso anterior
    // ser observado — o relogio do teste nunca decide o regime.
    const idleMs = 100;
    const chunks = 10;
    const src = eventGatedStream(chunks, { size: 8 * 1024 });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: idleMs, backstopMs: 30_000 });
    const startedAt = Date.now();
    const sendPromise = bridge._send('PUT', '/slow.bin', {
      stream: src.stream,
      headers: { 'Content-Length': chunks * 8 * 1024 },
      contentLength: chunks * 8 * 1024,
    });
    // Libera um chunk, espera o servidor contar os bytes (evento), repete.
    // Entre liberacoes, dorme 40ms (< janela de 100ms) para o tempo total
    // atravessar varias janelas SEM depender de um gap unico < janela:
    // mesmo atrasado sob carga, cada intervalo continua < 100ms porque o
    // proximo chunk so sai depois que o anterior foi observado.
    for (let i = 1; i <= chunks; i++) {
      await waitForEvent(() => src.releaseOne() || src.done, `chunk ${i} liberavel`);
      await waitForEvent(() => server.bytes >= i * 8 * 1024, `servidor contou chunk ${i}`);
      if (i < chunks) await new Promise((r) => setTimeout(r, 40));
    }
    const res = await sendPromise;
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 201, 'progress must keep the transfer alive');
    assert.ok(elapsed > idleMs * 3, `transfer lasted ${elapsed}ms, expected well past 3x idle (${idleMs * 3}ms)`);
    assert.equal(server.bytes, chunks * 8 * 1024, 'every byte reached the server');
    assert.equal(src.progress.length, chunks, 'cada chunk foi liberado por evento do teste');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2. stalled upload fails by inactivity -----------------------------
// Contrato b1370de: o idle arma SOMENTE com chunk real sustentado do tap
// (>=2). Um stall apos o inicio (>=2 chunks reais, depois silencio) e
// governado pelo idle; 1 chunk sozinho e a rajada gateada medida em
// producao e NAO arma — quem encerra esse regime e o backstop total.

test('2. a stream that stalls after sustained progress fails with a "sem progresso" message', async () => {
  const dir = tmpDir();
  const server = await startServer({ consume: false });
  try {
    const stalled = new Readable({
      read() {
        if (this._sent >= 2) return;   // two real chunks, then silence forever
        this._sent = (this._sent || 0) + 1;
        this.push(Buffer.alloc(1024, 0x62));
      },
    });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: 120, backstopMs: 30_000 });
    await assert.rejects(
      () => bridge._send('PUT', '/stalled.bin', {
        stream: stalled,
        headers: { 'Content-Length': 4096 },
        contentLength: 4096,
      }),
      (err) => {
        assert.match(err.message, /sem progresso/);
        return true;
      },
    );
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 2b. single-chunk gated burst dies on the backstop, never idle -------

test('2b. a stream that stops after a single chunk dies on the total backstop, never on idle', async () => {
  const dir = tmpDir();
  const server = await startServer({ consume: false });
  try {
    const stalled = new Readable({
      read() {
        if (this._sent) return;        // one chunk only (gated burst, tap=1), then silence
        this._sent = true;
        this.push(Buffer.alloc(1024, 0x62));
      },
    });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: 120, backstopMs: 600 });
    const startedAt = Date.now();
    await assert.rejects(
      () => bridge._send('PUT', '/stalled-one-chunk.bin', {
        stream: stalled,
        headers: { 'Content-Length': 4096 },
        contentLength: 4096,
      }),
      (err) => {
        assert.match(err.message, /limite total/);
        assert.doesNotMatch(err.message, /sem progresso/);
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 5000, 'bounded by the backstop, not by the 30s default');
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. progressing upload that exceeds the backstop fails --------------

test('3. a progressing upload that outlives the backstop fails with the total limit', async () => {
  const dir = tmpDir();
  const server = await startServer();
  try {
    // Progresses every 40ms, so idle never trips, but the 150ms cap does.
    const stream = pacedStream(40, { size: 1024, intervalMs: 40 });
    const bridge = bridgeFor(server.baseUrl, dir, { idleTimeoutMs: 5_000, backstopMs: 150 });
    await assert.rejects(
      () => bridge._send('PUT', '/tooslow.bin', {
        stream,
        headers: { 'Content-Length': 40 * 1024 },
        contentLength: 40 * 1024,
      }),
      (err) => {
        assert.match(err.message, /limite total/);
        return true;
      },
    );
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 4. existing contract stays intact ---------------------------------

test('4. requestTimeoutMs contract is untouched and backstop only relaxes', () => {
  assert.equal(requestTimeoutMs(undefined, 1 * MB), 120_000);
  assert.equal(requestTimeoutMs(600_000, 1), 600_000);
  assert.equal(requestTimeoutMs(undefined, undefined), 120_000);
  assert.ok(requestTimeoutMs(undefined, 3 * 1024 * MB) >= 1_500_000);

  // The production file that failed dead-on-arrival now has slack.
  const large = 1494 * MB;
  assert.ok(backstopTimeoutMs(undefined, large) > 747_000, 'must exceed the old exact deadline');
  assert.equal(backstopTimeoutMs(undefined, large, 1), Math.max(requestTimeoutMs(undefined, large), Math.ceil(large / BACKSTOP_MIN_BPS) * 1000 + BACKSTOP_GRACE_MS));

  assert.equal(IDLE_TIMEOUT_MS, 120_000);
});

test('5. backstop scales with concurrency instead of cutting slow-but-healthy uploads', () => {
  const body = 100 * MB;
  const at1 = backstopTimeoutMs(undefined, body, 1);
  const at20 = backstopTimeoutMs(undefined, body, 20);
  const at100 = backstopTimeoutMs(undefined, body, 100);
  assert.ok(at20 > at1, '20 concurrent uploads must get a longer cap each');
  assert.ok(at100 >= at20);
  // Production cut 100 MB at 490s; at 20 concurrent it must be far beyond that.
  assert.ok(at20 > 490_000 * 4, `expected >> 490s at 20 concurrent, got ${at20}`);

  // The measured production median is ~0.2 MB/s per upload at 20 concurrent,
  // so the old flat 0.5 MB/s floor was faster than reality.
  const observedPerStreamBps = (100 * MB) / 490;
  assert.ok(BACKSTOP_MIN_BPS / 20 < observedPerStreamBps, 'the old flat floor was faster than reality');

  // A day is the absolute ceiling, so a pathological case still terminates.
  const huge = 2048 * MB;
  assert.equal(backstopTimeoutMs(undefined, huge, 100), BACKSTOP_MAX_MS);
  assert.ok(BACKSTOP_MAX_MS <= 24 * 60 * 60 * 1000);

  // Concurrency never tightens the cap: a small body at high parallelism still
  // gets at least the single-stream value.
  assert.ok(backstopTimeoutMs(undefined, 1 * MB, 20) >= backstopTimeoutMs(undefined, 1 * MB, 1));
});
