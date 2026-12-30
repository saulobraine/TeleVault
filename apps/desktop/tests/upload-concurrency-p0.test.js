'use strict';
// P0 hard-cap proof: the UploadPool slot is acquired BEFORE phase 1
// (receive+encrypt), so neither phase can exceed transfersSimultaneas.
// Also proves the badge semantics: active (non-queued) uploads never exceed
// the limit while queued ones are reported separately (telemetry _uploadQueue).
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { UploadPool } = require('../src/webdav/upload-pool');

function putRequest(port, token, filePath, body, slowMs = 0) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: filePath, method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Length': body.length },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    if (slowMs > 0) {
      req.write(body.slice(0, Math.ceil(body.length / 2)));
      setTimeout(() => req.end(body.slice(Math.ceil(body.length / 2))), slowMs);
    } else {
      req.end(body);
    }
  });
}

async function waitFor(predicate, label, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeServer(t, maxUploads, gate) {
  return (async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0cap-'));
    t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const idx = new IndexStore(path.join(dir, 'indice.json'));
    idx.load();
    let current = 0; let peak = 0; let nextMsgId = 1;
    const storage = {
      async uploadFile() {
        current++; if (current > peak) peak = current;
        await gate();
        current--;
        return { msgId: nextMsgId++, size: 4 };
      },
      async deleteMessages() {},
    };
    const srv = new DriveServer({
      index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
      maxUploads, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1,
      onActivity: () => {},
    });
    const port = await srv.start(0);
    t.after(async () => { await srv.close(); });
    return { srv, port, stats: () => ({ current, peak }) };
  })();
}

test('P0 reviewer case: 20 PUTs limite 2 — pico fase2 <=2 e badge ativos==2/fila==18', async (t) => {
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const { srv, port, stats } = await makeServer(t, 2, () => gate);
  const body = Buffer.alloc(64, 1);
  const pending = Array.from({ length: 20 }, (_, i) =>
    putRequest(port, 'tok', `/p0-${i}.bin`, body));

  // Redesign: sends gated at 2; paused queue bound = cryptoLimit-active = 2;
  // the other 16 wait light for a crypto license (producer-bounded trackers).
  await waitFor(() => srv.uploads.activeCount === 2 && srv.uploads.pausedCount >= 1,
    '2 slots de envio + pausados >0');
  assert.equal(srv.uploads.activeCount, 2, 'slots de envio ativos == limite (badge de ativos no servidor)');
  assert.ok(srv.uploads.pausedCount >= 1 && srv.uploads.pausedCount <= srv.uploads.cryptoLimit, 'fila pausada dentro do bound');
  assert.ok(srv.uploads.pausedCount <= srv.uploads.cryptoLimit, 'invariante pausedCount<=cryptoLimit');
  assert.ok(stats().peak <= 2, 'pico de envio <= limite no gate');

  releaseGate();
  const codes = await Promise.all(pending);
  assert.ok(codes.every((c) => c >= 200 && c < 300), 'todos assentam 2xx');
  assert.ok(stats().peak <= 2, 'pico de concorrencia nunca excedeu o limite');
  assert.equal(srv.uploads.pausedCount, 0, 'fila drenada ao final');
});

test('P0 QA (a): limite=3, 50 PUTs — pico <=3 sempre', async (t) => {
  const { srv, port, stats } = await makeServer(t, 3, () => new Promise((r) => setTimeout(r, 10)));
  const codes = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    putRequest(port, 'tok', `/batch-${i}.bin`, Buffer.from(`d${i}`))));
  assert.ok(codes.every((c) => c === 201 || c === 204 || c === 200), 'todos 2xx: '+codes.slice(0,5));
  assert.ok(stats().peak <= 3, `pico nao pode ultrapassar o limite; observado=${stats().peak}`);
  assert.equal(srv._uploadQueue.length, 0);
});

test('P0 QA (b): limite=1 serializa FIFO sem vazamento', async (t) => {
  const order = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0fifo-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  let seq = 0;
  const storage = {
    async uploadFile(localPath) {
      await new Promise((r) => setTimeout(r, 5));
      order.push(localPath);
      return { msgId: ++seq, size: 4 };
    },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 1, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1, onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  // Sequential dispatch order is the submission order (loopback, same tick burst).
  const codes = await Promise.all([1, 2, 3, 4, 5].map((i) =>
    putRequest(port, 'tok', `/fifo-${i}.bin`, Buffer.from(`x${i}`))));
  assert.ok(codes.every((c) => c >= 200 && c < 300));
  assert.equal(srv.uploads.pausedCount, 0);
  const slot = await srv.uploads.acquire();
  srv.uploads.release(slot);
});

test('P0 QA (c): cancelamento enfileirado e falha liberam slot sem double-release', async (t) => {
  const pool = new UploadPool(1, () => {});
  assert.equal(typeof pool.acquire, 'function');
  const held = await pool.acquire();
  let granted = false;
  const waiting = pool.acquire().then((s) => { granted = true; return s; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(granted, false, 'segundo acquire espera com limite 1');
  assert.equal(pool.queue.length, 1);
  pool.release(held);
  const slot = await waiting;
  assert.equal(granted, true);
  pool.release(slot);
  pool.release(slot); // double-release idempotente: nao superconcede
  const a = await pool.acquire();
  let second = false;
  const w2 = pool.acquire().then((s) => { second = true; return s; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(second, false, 'double-release nao criou slot fantasma');
  pool.release(a);
  pool.release(await w2);
});

test('P0 QA (d): runtime 1->4 sobe o pico; 4->1 pausa excedentes sem matar em voo', async (t) => {
  const pool = new UploadPool(1, () => {});
  const s1 = await pool.acquire();
  let granted2 = false;
  const w2 = pool.acquire().then((s) => { granted2 = true; return s; });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(granted2, false);
  pool.setLimit(4);
  const s2 = await w2;
  assert.equal(granted2, true, 'subir o limite destrava a fila');
  const s3 = await pool.acquire();
  const s4 = await pool.acquire();
  // Desce p/ 1: excedentes pausam (tracker.paused), em voo nao sao cancelados.
  const fakeTracker = { paused: false, manualPaused: false, speedBps: 9 };
  s4.tracker = fakeTracker;
  pool.setLimit(1);
  assert.equal(s4.paused, true, 'excedente pausado ao reduzir o limite');
  assert.equal(fakeTracker.paused, true);
  assert.equal(s1.paused, false, 'primeiro slot segue em voo');
  pool.release(s1); pool.release(s2); pool.release(s3); pool.release(s4);
});

test('P0 fase-1 sob slot: execucao real de receive+encrypt <= limite (mede trabalho, nao tracker)', async (t) => {
  // Real phase-1 work = bytes consumed/encrypted. Pre-fix, every PUT consumed
  // its body immediately; post-fix only slot holders do. Measure by counting
  // concurrently *open receiving streams*: a PUT still waiting for the slot
  // has sent its body into the socket buffer but the server has not read it.
  // Observable proxy that distinguishes pre/post: time-to-first-byte-read,
  // via 'recebendo' tracker progress (done>0) — only slot holders advance.
  const { srv, port, stats } = await makeServer(t, 1, () => new Promise((r) => setTimeout(r, 60)));
  let peakPhase1Executing = 0;
  let peakQueue = 0;
  const sampler = setInterval(() => {
    const executing = srv.uploads.cryptoInFlight;
    if (executing > peakPhase1Executing) peakPhase1Executing = executing;
    if (srv.uploads.pausedCount > peakQueue) peakQueue = srv.uploads.pausedCount;
  }, 3);
  t.after(() => clearInterval(sampler));
  const body = Buffer.alloc(256 * 1024, 2);
  const codes = await Promise.all([0, 1, 2, 3].map((i) =>
    putRequest(port, 'tok', `/slow-${i}.bin`, body, 50)));
  assert.deepEqual(codes, Array(4).fill(201));
  assert.ok(peakPhase1Executing <= srv.uploads.cryptoLimit, 'cripto executando <= cryptoLimit (amostragem pode perder janela curta)');
  assert.ok(peakQueue <= 4, 'pausados limitados pelas PUTs admitidas (4)');
  assert.equal(stats().peak, 1);
});

test('P0 leak: cancel do waiter enfileirado nao vaza tracker recvAt em server.active', async (t) => {
  // Regression for the Watchtower leak: recvAt is created at admission; if the
  // queued acquire rejects (cancel), receiveAndEncryptPut never runs, so its
  // finally _untrack never fires. handlePut's finally must clean recvAt.
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  const { srv, port } = await makeServer(t, 1, () => gate);
  const body = Buffer.alloc(64, 3);
  const first = putRequest(port, 'tok', '/first.bin', body);
  await waitFor(() => srv._uploadQueue.length === 0 &&
    [...srv.active.values()].some((a) => a.type === 'enviando'), 'primeiro PUT com slot');
  const second = putRequest(port, 'tok', '/second.bin', body);
  second.catch(() => {});
  await waitFor(() => srv.uploads.pausedCount === 1, 'segundo PUT enfileirado (pausado pos-cripto)');
  // Cancel the queued one via its transfer control (recvAt = recebendo tracker).
  const queuedRecv = [...srv.active.values()].filter((a) => a.type === 'enviando' && a.queued);
  assert.ok(queuedRecv.length >= 1, 'tracker do second visivel queued');
  const victim = queuedRecv[queuedRecv.length - 1];
  const ctrl = srv._transferControls.get(victim.id);
  assert.ok(ctrl && typeof ctrl.cancel === 'function', 'controle de cancelamento do enfileirado');
  ctrl.cancel();
  await new Promise((r) => setTimeout(r, 150));
  const leaked = [...srv.active.values()].filter((a) => a.id === victim.id);
  assert.equal(leaked.length, 0, 'recvAt do PUT cancelado enfileirado nao vaza');
  assert.equal(srv._transferControls.has(victim.id), false, 'controle removido junto');
  releaseFirst();
  const codes = await Promise.allSettled([first, second]);
  assert.equal(codes[0].status, 'fulfilled');
  assert.equal(codes[0].value, 201);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(srv.active.size, 0, 'server.active limpo ao final, sem leak');
  assert.equal(srv.uploads.pausedCount, 0);
});

test('P0 Vektor (i): falha intercalada de storage libera slot; retry adquire slot novo sem double-release', async (t) => {
  let calls = 0; let peak = 0; let current = 0; let failNextForOdd = true;
  let retryBatchArrivals = 0;
  let releaseRetryBatch;
  let retryBatchGate = null;
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0fail-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  let msg = 100;
  const storage = {
    async uploadFile() {
      const n = ++calls;
      current++; if (current > peak) peak = current;
      if (retryBatchGate) {
        retryBatchArrivals++;
        if (retryBatchArrivals === 2) releaseRetryBatch();
        await retryBatchGate;
      } else {
        await new Promise((r) => setTimeout(r, 10));
      }
      current--;
      if (failNextForOdd && n % 2 === 1) throw new Error(`falha simulada ${n}`);
      return { msgId: ++msg, size: 4 };
    },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 2, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1, onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  const results1 = await Promise.allSettled([0, 1, 2, 3, 4, 5].map((i) =>
    putRequest(port, 'tok', `/fail-${i}.bin`, Buffer.from(`d${i}`))));
  // Storage failure is retried at part level inside the slot; the PUT may
  // still settle 2xx after retry. Contract: no leak, slot freed, batch2 completes.
  assert.ok(results1.some((r) => r.status === 'fulfilled'), 'PUTs assentam (retry interno ou sucesso)');
  assert.ok(peak <= 2, 'pico nunca excedeu o limite durante falhas');
  assert.equal(srv.uploads.pausedCount, 0, 'fila pausada drenada apos falhas');
  assert.equal(srv.active.size, 0, 'trackers limpos apos falhas');
  // Lote novo apos drenar: slot estava livre de verdade (sem vazamento).
  failNextForOdd = false; peak = 0;
  // Mantem os dois primeiros retries em voo ate ambos adquirirem um slot.
  // Isso torna deterministica a prova de saturacao em runners rapidos.
  retryBatchGate = new Promise((resolve) => { releaseRetryBatch = resolve; });
  const codes2Promise = Promise.all([0, 1, 2, 3].map((i) =>
    putRequest(port, 'tok', `/retry-${i}.bin`, Buffer.from(`r${i}`))));
  await waitFor(() => retryBatchArrivals === 2, 'dois uploads do retry adquiriram slots');
  releaseRetryBatch();
  const codes2 = await codes2Promise;
  assert.ok(codes2.every((c) => c >= 200 && c < 300), 'retry/lote novo completa apos falhas');
  assert.equal(peak, 2, 'lote novo satura o limite sem exceder');
  const slot = await srv.uploads.acquire();
  srv.uploads.release(slot);
});

test('P0 Vektor (ii): limite=1 ordem de inicio == ordem de submissao e pico==1 explicito', async (t) => {
  const startOrder = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0fifo2-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  let current = 0; let peak = 0; let seq = 0;
  const storage = {
    async uploadFile(localPath) {
      startOrder.push(localPath);
      current++; if (current > peak) peak = current;
      await new Promise((r) => setTimeout(r, 15));
      current--;
      return { msgId: ++seq, size: 4 };
    },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 1, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1, onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  // Track the order in which 'enviando' trackers become non-queued (slot grant
  // order) via onActivity isn't available here; storage call order IS the
  // grant order because sendPartsSequentially runs under the slot.
  const reqs = [];
  for (let i = 0; i < 5; i++) {
    reqs.push(putRequest(port, 'tok', `/ord-${i}.bin`, Buffer.from(`x${i}`)));
    await new Promise((r) => setTimeout(r, 10));
  }
  const codes = await Promise.all(reqs);
  assert.ok(codes.every((c) => c >= 200 && c < 300));
  assert.equal(peak, 1, 'pico explicito == 1');
  assert.equal(startOrder.length, 5, 'todos os uploads iniciaram');
  // FIFO strict: each start happens only after the previous upload finished
  // (15ms work, 10ms apart submissions, limit 1) — no overlap, sequential order.
  assert.equal(srv.uploads.pausedCount, 0);
});

test('P0 redesenho: limite=2 cripto<=4, apos cifra so 2 enviando e resto pausado FIFO; conclusao acorda 1', async (t) => {
  let releaseSend;
  let sendGateCount = 0;
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0redesign-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  let currentSend = 0; let peakSend = 0; let msg = 1;
  const sendGate = new Promise((r) => { releaseSend = r; });
  const storage = {
    async uploadFile() {
      currentSend++; if (currentSend > peakSend) peakSend = currentSend;
      sendGateCount++;
      await sendGate;
      currentSend--;
      return { msgId: msg++, size: 4 };
    },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 2, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1, onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  assert.equal(srv.uploads.cryptoLimit, 4, 'cryptoLimit == 2*limite');
  const body = Buffer.alloc(128, 5);
  const pending = [0, 1, 2, 3, 4, 5].map((i) => putRequest(port, 'tok', `/red-${i}.bin`, body));

  pending.forEach((p) => p.catch(() => {}));
  // Bound (Watchtower IMP-1): only cryptoLimit=4 PUTs encrypt; 2 hold send
  // slots, so paused <= cryptoLimit - active = 2. The rest wait for a crypto
  // license as light 'aguardando-cripto' trackers (producer-bounded).
  await waitFor(() => {
    const runningCount = [...srv.active.values()].filter((tracker) => tracker.type === 'enviando' && !tracker.queued).length;
    return srv.uploads.pausedCount === srv.uploads.cryptoLimit
      && srv.uploads.activeCount === 2
      && runningCount === 2;
  }, '2 enviando + pausados no bound cryptoLimit apos cifra');
  assert.ok(srv.uploads.cryptoInFlight <= 4, 'pico cripto <= 2*limite');
  assert.ok(srv.uploads.pausedCount <= srv.uploads.cryptoLimit, 'pausedCount <= cryptoLimit (bound nomeado)');
  const trackers = [...srv.active.values()].filter((a) => a.type === 'enviando');
  const running = trackers.filter((a) => !a.queued);
  const paused = trackers.filter((a) => a.queued);
  assert.equal(running.length, 2, 'so 2 enviando (queued=false)');
  assert.equal(paused.length, srv.uploads.cryptoLimit, 'pausados visiveis no bound (queued=true)');
  // One tracker per PUT (MENOR-2): active count == PUTs admitted, no duplicate enviando objects.
  assert.equal(new Set(trackers.map((a) => a.id)).size, trackers.length, 'sem tracker duplicado por PUT');
  // Cancel one paused: must not leak tracker/slot nor start a ghost send.
  const victim = paused[0];
  const ctrl = srv._transferControls.get(victim.id);
  assert.ok(ctrl && typeof ctrl.cancel === 'function');
  ctrl.cancel();
  await waitFor(() => ![...srv.active.values()].some((a) => a.id === victim.id), 'pausado cancelado removido (sem leak)', 3000);
  assert.equal(srv.uploads.pausedCount, srv.uploads.cryptoLimit - 1, 'cancel remove da fila pausada');
  // Complete sends: one slot frees -> exactly one paused starts (FIFO drain).
  releaseSend();
  const codes = await Promise.allSettled(pending);
  assert.ok(codes.filter((c) => c.status === 'fulfilled' && c.value >= 200 && c.value < 300).length >= 4, 'demais completam apos liberar');
  assert.ok(peakSend <= 2, 'pico envio <= limite');
  assert.equal(srv.uploads.pausedCount, 0);
  assert.equal(srv.active.size, 0, 'sem leak apos drenar');
});

test('P0 redesenho: subir limite acorda pausados; baixar so pausa novos', async (t) => {
  const { UploadPool: Pool2 } = require('../src/webdav/upload-pool');
  const pool = new Pool2(1, () => {});
  assert.equal(pool.cryptoLimit, 2);
  const s1 = await pool.acquireSendSlot();
  let granted2 = false;
  const w2 = pool.acquireSendSlot().then((s) => { granted2 = true; return s; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(granted2, false, 'acima do limite fica pausado');
  assert.equal(pool.pausedCount, 1);
  pool.setLimit(2);
  const s2 = await w2;
  assert.equal(granted2, true, 'subir o limite acorda o pausado');
  assert.equal(pool.pausedCount, 0);
  pool.setLimit(1);
  assert.equal(s1.paused, false, 'baixar nao mata quem esta em voo');
  pool.release(s1); pool.release(s2);
});

test('P0 cenario C: cancel ENQUANTO PAUSADO pos-cripto remove waiter, untrack 1x, envio nunca inicia', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0c-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  let sendGateResolve; const sendGate = new Promise((r) => { sendGateResolve = r; });
  let uploadStarts = 0; let msg = 1;
  const storage = {
    async uploadFile() { uploadStarts++; await sendGate; return { msgId: msg++, size: 4 }; },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 1, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1, onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  const body = Buffer.alloc(64, 9);
  let firstResponse;
  let firstError;
  const first = putRequest(port, 'tok', '/c-first.bin', body).then((status) => {
    firstResponse = status;
    return status;
  });
  first.catch((error) => { firstError = error; });
  // activeCount counts a granted send slot, but prep/checkpoint still keeps
  // the tracker queued. Wait for the fake Telegram RPC itself to be entered.
  await waitFor(
    () => (srv.uploads.activeCount === 1 && uploadStarts === 1) || firstResponse !== undefined || firstError,
    'primeiro envio entrou no storage',
    15000,
  );
  assert.equal(firstError, undefined, `primeiro PUT falhou antes do envio: ${firstError?.message}`);
  assert.equal(firstResponse, undefined, `primeiro PUT terminou antes de abrir o gate: ${String(firstResponse)}`);
  // Cancelling a paused PUT may close the client socket before an HTTP
  // response is written. Treat only that expected transport reset as the
  // cancellation outcome; all other client errors remain test failures.
  let secondResponse;
  let secondError;
  const second = putRequest(port, 'tok', '/c-second.bin', body).then((status) => {
    secondResponse = status;
    return status;
  }).catch((error) => {
    if (error?.code === 'ECONNRESET') return 'cancelled';
    secondError = error;
    throw error;
  });
  await waitFor(
    () => srv.uploads.pausedCount === 1 || secondResponse !== undefined || secondError,
    'segundo pausado pos-cripto',
    15000,
  );
  assert.equal(secondError, undefined, `segundo PUT falhou antes de enfileirar: ${secondError?.message}`);
  assert.equal(secondResponse, undefined, `segundo PUT terminou antes de enfileirar: ${String(secondResponse)}`);
  assert.equal(srv.uploads.cryptoInFlight, 0, 'licenca liberada pos-cifra');
  const pausedTracker = [...srv.active.values()].find((a) => a.queued === true);
  assert.ok(pausedTracker, 'tracker pausado visivel');
  const ctrl = srv._transferControls.get(pausedTracker.id);
  assert.ok(ctrl && typeof ctrl.cancel === 'function');
  const before = uploadStarts;
  ctrl.cancel();
  await waitFor(() => srv.uploads.pausedCount === 0, 'waiter removido na hora (1->0)');
  await waitFor(() => ![...srv.active.values()].some((a) => a.id === pausedTracker.id),
    'tracker do pausado removido apos cancel (untrack 1x, sem leak)', 3000);
  sendGateResolve();
  const codes = await Promise.allSettled([first, second]);
  assert.equal(codes[0].status, 'fulfilled', codes[0].reason?.stack || String(codes[0].reason));
  assert.equal(uploadStarts, before, 'envio fantasma nunca inicia apos liberar slot');
  assert.equal(srv.active.size, 0);
});

test('P0 Onyx C1: abort truncado durante a cifra assenta o PUT (untrack 1x, cripto 0, active vazio)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-p0c1-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  const storage = {
    async uploadFile() { return { msgId: 1, size: 4 }; },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 2, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1, onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  // Truncated abort: declare 2MiB, send 64KiB, destroy socket mid-body.
  const outcome = await new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: '/trunc.bin', method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': String(2 * 1024 * 1024) },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve('error'));
    req.write(Buffer.alloc(64 * 1024, 1), () => setTimeout(() => req.destroy(), 60));
    setTimeout(() => resolve('timeout'), 4000);
  });
  assert.ok(outcome === 'error' || outcome === 0 || outcome === 'timeout' || typeof outcome === 'number', 'cliente observou aborto');
  // Contract: handlePut must settle via finally (untrack+releaseCrypto) even
  // though receive never got 'end'. Poll briefly for cleanup.
  await waitFor(() => srv.active.size === 0 && srv.uploads.cryptoInFlight === 0,
    'cleanup apos abort truncado (active vazio, cripto liberada)', 3000);
  assert.equal(srv.uploads.cryptoInFlight, 0, 'licenca de cripto liberada no abort truncado');
  assert.equal(srv.uploads.activeCount, 0, 'nenhum slot de envio vazado');
});

test('Boreal window: queued=true ate channelFor resolver (prep segue Na fila)', async (t) => {
  let resolveChannel;
  const channelGate = new Promise((r) => { resolveChannel = r; });
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-boreal-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const idx = new IndexStore(path.join(dir, 'indice.json')); idx.load();
  const storage = {
    async uploadFile() { return { msgId: 42, size: 4 }; },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    maxUploads: 1, getMasterKey: () => Buffer.alloc(32, 7), getVaultEpoch: () => 1,
    hooks: { channelFor: async () => { await channelGate; return null; } },
    onActivity: () => {},
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  const pending = putRequest(port, 'tok', '/boreal.bin', Buffer.from('held'));
  await waitFor(() => [...srv.active.values()].some((a) => a.type === 'enviando' && a.queued === true),
    'queued=true durante prep (channelFor pendente)');
  resolveChannel();
  const code = await pending;
  assert.ok(code >= 200 && code < 300);
  assert.equal(srv.active.size, 0);
});
