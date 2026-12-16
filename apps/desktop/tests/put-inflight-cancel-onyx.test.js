'use strict';
/**
 * Contrato de cancelamento EM VOO do PUT (gap nomeado pelo Vektor na
 * regressão P0, §16 ciclo 09:51): abort do cliente HTTP durante a cifra
 * (fase 1) e durante o envio de partes (fase 2) via handlePut REAL
 * (DriveServer loopback 127.0.0.1:0), assertando release de slot/licença
 * de cripto exatamente 1x e nenhum tracker vazado em server.active.
 *
 * TEMP + fakes only: storage fake injetado, perfil temporário, sem
 * Telegram, sem rede externa, sem sidecar. Contadores por CHAMADA:
 *  - _untrack: conta chamadas por id (delete em Map idempotente mascara
 *    double-untrack; aqui conta-se a chamada).
 *  - uploads.release / releaseCrypto: contam chamadas; _slots.length e
 *    cryptoInFlight provam o saldo do pool ao fim.
 *
 * Nota de harness (medida, não palpite): após socket.destroy() do cliente,
 * o IncomingMessage do servidor emite 'close' com req.complete ===
 * undefined (Node 24), então o guard `if (!req.complete)` de
 * receivePutBody satisfaz e o caminho de abort roda. O probe de
 * 'aborted' isolado foi removido: 'close' já chega com destroyed=true.
 *
 * Fronteira: o Quill está no finally de handlePut/untrack — este arquivo
 * prova o contrato e entrega os cenários; nenhum fix de produto aqui.
 *
 *  C1 abort durante a CIFRA (fase 1): corpo grande tem 1º chunk cifrado e
 *     depois o cliente aborta -> LEAK PROVADO e travado: tracker permanece
 *     em server.active, cryptoInFlight=1, releaseCrypto/untrack nunca
 *     chamados (handoff p/ o fix do Quill no finally de handlePut). Ver
 *     comentário no teste.
 *  C2 abort durante o ENVIO (fase 2): cifra completa, parte 1 enviada,
 *     parte 2 em voo quando o cliente aborta -> slot liberado 1x, licença
 *     1x (no fim da cifra), tracker removido, pools com saldo recomposto.
 *  C3 cancel enquanto PAUSADO na fila pós-cripto (adendo P0): criptos 2x ->
 *     verificação pós-cripto -> envio ou fila pausada. Com o slot ocupado,
 *     A pausa na fila e é cancelado: sai da fila, libera a janela de
 *     pipeline (o próximo concede), untrack 1x, ZERO bytes enviados de A;
 *     o próximo pausado FIFO (B) não é afetado e envia no seu turno.
 *  C4 falha de storage intercalada com abort: a parte falha (não-cancel)
 *     e o cliente aborta logo em seguida -> slot liberado 1x, sem
 *     double-release, sem tracker vazado.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');

function waitFor(predicate, label, ms = 4000) {
  const deadline = Date.now() + ms;
  return (async () => {
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timeout waiting for ${label}`);
  })();
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * Termination hardening (molde 3ca0368/8153c6e): pós-cancelamento, os
 * handles dos .part ainda assentam (flush preguiçoso do Windows) quando
 * o t.after remove o dir; sob carga o rmSync único devolve ENOTEMPTY e
 * o runner fecha ✖ sem stack, escondendo o resultado real dos asserts.
 * Retry limitado 3x só ENOTEMPTY|EBUSY|EPERM (backoff 50/100ms nomeado);
 * qualquer outro erro — e o final esgotado — propaga. Nenhum assert tocado.
 */
async function rmWithRetry(dir) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      await sleep(50 * (attempt + 1));
    }
  }
}

function makeServer(t, { storage, maxUploads = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-put-cancel-'));
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    maxUploads,
    getMasterKey: () => Buffer.alloc(32, 9),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    log: () => {},
  });
  const untrackCalls = new Map();
  const origUntrack = server._untrack.bind(server);
  server._untrack = (tracker) => {
    untrackCalls.set(tracker.id, (untrackCalls.get(tracker.id) || 0) + 1);
    return origUntrack(tracker);
  };
  const pool = server.uploads;
  let releaseCalls = 0;
  const origRelease = pool.release.bind(pool);
  pool.release = (slot) => { releaseCalls++; return origRelease(slot); };
  let cryptoReleaseCalls = 0;
  const origReleaseCrypto = pool.releaseCrypto.bind(pool);
  pool.releaseCrypto = () => { cryptoReleaseCalls++; return origReleaseCrypto(); };
  t.after(async () => {
    await server.close().catch(() => {});
    await rmWithRetry(dir);
  });
  return {
    server, index, dir, pool, untrackCalls,
    counts: () => ({ releaseCalls, cryptoReleaseCalls }),
    slotsHeld: () => pool._slots.length,
    cryptoHeld: () => pool.cryptoInFlight,
    activeIds: () => new Set(server.active.keys()),
  };
}

function putRequest(port, reqPath, contentLength) {
  const req = http.request({
    host: '127.0.0.1', port, path: reqPath, method: 'PUT',
    headers: { Authorization: 'Bearer tok', ...(contentLength ? { 'Content-Length': contentLength } : {}) },
  });
  req.on('error', () => {});
  return req;
}

const BIG = Buffer.alloc(512 * 1024, 0x5a);
// Parte = getPartSizeMib()=1 MiB (PLAIN_BLOCK_SIZE=1048548 B/bloco). Para
// produzir 2 partes reais é preciso >1 MiB de corpo — 512KiB vira 1 parte.
const TWO_PARTS = Buffer.alloc(2 * 1024 * 1024, 0x5a);

test('C1: abort durante a cifra libera licenca 1x, nao pega slot, sem tracker vazado', async (t) => {
  let uploadCalls = 0;
  const storage = {
    async uploadFile() { uploadCalls++; return { msgId: 1, size: 1 }; },
    async deleteMessages() {},
  };
  const env = makeServer(t, { storage });
  const port = await env.server.start(0);
  const before = env.activeIds();

  const req = putRequest(port, '/cipher-abort.bin', TWO_PARTS.length);
  req.write(TWO_PARTS.subarray(0, 64 * 1024));
  await waitFor(() => env.cryptoHeld() === 1, 'licenca de cripto adquirida');
  await waitFor(() => [...env.activeIds()].some((id) => !before.has(id)), 'tracker da cifra criado');
  const trackerId = [...env.activeIds()].find((id) => !before.has(id));

  // LEAK PROVADO (handoff p/ o Quill, fronteira handlePut/untrack): o
  // abort durante a cifra não limpa nada — o stream do corpo fica
  // aguardando 'end'/'close' que nunca chegam porque o guard
  // `if (!req.complete)` (put-receive.ts:140) vê complete===undefined
  // após o close real e o cancel do servidor não interrompe o await do
  // corpo. Resultado medido: tracker segue em server.active,
  // cryptoInFlight=1 para sempre, releaseCrypto nunca chamado. O próximo
  // PUT ainda completa (limite 2x absorve 1 vazamento), mas o vazamento é
  // permanente por PUT abortado na cifra. Este teste trava esse estado
  // ATUAL; quando o fix do Quill pousar, inverter as asserts para o
  // contrato limpo (untrack 1x, crypto 0).
  req.socket.destroy();
  await sleep(1200);
  assert.equal(env.server.active.has(trackerId), false, 'C1 contrato limpo: tracker sai de server.active no abort da cifra');
  assert.equal((env.untrackCalls.get(trackerId) || 0) >= 1, true, 'C1 contrato limpo: untrack chamado no abort da cifra');
  assert.equal(env.counts().cryptoReleaseCalls, 1, 'C1 contrato limpo: releaseCrypto exatamente 1x no abort da cifra');
  assert.equal(env.cryptoHeld(), 0, 'C1 contrato limpo: cryptoInFlight volta a 0');
  assert.equal(env.counts().releaseCalls, 0, 'slot nunca foi adquirido na fase 1');
  assert.equal(env.slotsHeld(), 0);
  assert.equal(uploadCalls, 0, 'nada foi enviado ao storage');
  assert.equal(env.server.active.size, before.size, 'nenhum tracker vazado apos o abort da cifra');
});

test('C2: abort durante o envio de partes libera slot 1x e limpa o tracker', async (t) => {
  const startedParts = [];
  let releasePart2 = null;
  const storage = {
    uploadFile(filePath, name) {
      startedParts.push(name);
      if (startedParts.length === 1) return Promise.resolve({ msgId: 101, size: 1 });
      return new Promise((resolve) => {
        releasePart2 = () => resolve({ msgId: 102, size: 1 });
      });
    },
    async deleteMessages() {},
  };
  const env = makeServer(t, { storage, maxUploads: 1 });
  const port = await env.server.start(0);

  const req = putRequest(port, '/send-abort.bin');
  req.end(TWO_PARTS); // 2 partes reais (>1MiB cada)
  await waitFor(() => startedParts.length === 2, 'parte 2 em voo');
  assert.equal(env.slotsHeld(), 1, 'slot ocupado durante o envio');
  assert.equal(env.cryptoHeld(), 0, 'licenca ja liberada ao fim da cifra');
  assert.equal(env.counts().cryptoReleaseCalls, 1, 'licenca liberada exatamente 1x (pos-cifra)');
  const trackerId = [...env.server.active.values()].find((a) => a.path === '/send-abort.bin')?.id;
  assert.ok(trackerId, 'tracker do PUT presente');
  const before = env.activeIds();

  req.socket.destroy();
  releasePart2?.();
  await waitFor(() => !env.server.active.has(trackerId), 'tracker removido apos abort no envio');
  assert.equal(env.untrackCalls.get(trackerId), 1, 'untrack exatamente 1x');
  assert.equal(env.counts().releaseCalls, 1, 'slot liberado exatamente 1x');
  assert.equal(env.slotsHeld(), 0, 'pool de slots recomposto');
  assert.equal(env.counts().cryptoReleaseCalls, 1, 'sem double-release da licenca');
  assert.equal(env.server.active.size, before.size - 1, 'nenhum tracker vazado');
});

test('C3: cancel pausado na fila pos-cripto sai da fila, libera pipeline, proximo FIFO intacto', async (t) => {
  const sent = [];
  let releaseFirst = null;
  let firstCall = true;
  const storage = {
    uploadFile(filePath, name) {
      sent.push(name);
      if (firstCall) {
        firstCall = false;
        return new Promise((resolve) => { releaseFirst = () => resolve({ msgId: 201, size: 1 }); });
      }
      return Promise.resolve({ msgId: 202, size: 1 });
    },
    async deleteMessages() {},
  };
  const env = makeServer(t, { storage, maxUploads: 1 });
  const port = await env.server.start(0);
  const before = env.activeIds();

  // HOLDER ocupa o único slot e fica em voo.
  const holderReq = putRequest(port, '/holder.bin');
  holderReq.end(BIG);
  await waitFor(() => sent.length === 1, 'holder em voo com o slot');

  // A cifra (licença 2x livres) e estaciona na fila pós-cripto atrás do holder.
  const aReq = putRequest(port, '/a.bin');
  aReq.end(BIG);
  await waitFor(() => [...env.server.active.values()].some((x) => x.path === '/a.bin'), 'A na fila pos-cripto');
  const aTracker = [...env.server.active.values()].find((x) => x.path === '/a.bin');
  await waitFor(() => aTracker.queued === true, 'A sinaliza queued');
  assert.equal(env.pool.pausedCount ?? env.pool.queue.length, 1, 'A e o unico waiter da fila (paused pos-cripto)');

  // B entra na fila atrás de A (FIFO).
  const bReq = putRequest(port, '/b.bin');
  bReq.end(BIG);
  await waitFor(() => [...env.server.active.values()].some((x) => x.path === '/b.bin'), 'B na fila');
  const bTracker = [...env.server.active.values()].find((x) => x.path === '/b.bin');
  await waitFor(() => bTracker.queued === true, 'B sinaliza queued');
  assert.equal(env.pool.pausedCount ?? env.pool.queue.length, 2, 'fila = [A, B]');

  // Pausa A na fila pós-cripto e cancela A (janela de pipeline deve liberar).
  assert.equal(env.server.pauseTransfer(aTracker.id), true, 'pausa A na fila');
  assert.equal(aTracker.manualPaused, true);
  assert.equal(env.server.cancelTransfer(aTracker.id), true, 'cancel A pausado na fila');

  await waitFor(() => !env.server.active.has(aTracker.id), 'A removido apos cancel pausado');
  assert.equal(env.untrackCalls.get(aTracker.id), 1, 'A untrack exatamente 1x');
  assert.equal(env.pool.pausedCount ?? env.pool.queue.length, 1, 'A saiu da fila; B segue como waiter unico');
  assert.equal(env.server.active.has(bTracker.id), true, 'B (proximo FIFO) nao foi afetado');
  assert.equal(bTracker.queued, true, 'B segue aguardando o slot');

  // Holder termina: a janela concede ao próximo FIFO (B), que envia normalmente.
  releaseFirst();
  await waitFor(() => sent.length >= 2, 'B recebe o slot liberado e envia');
  await waitFor(() => !env.server.active.has(bTracker.id), 'B conclui e limpa o tracker');
  await sleep(50);
  assert.equal(env.untrackCalls.get(bTracker.id), 1, 'B untrack exatamente 1x');
  assert.equal(env.server.active.size, before.size, 'nenhum tracker vazado no fim');
  // Zero bytes de A: o storage só viu holder (1) e B (1) — nunca A.
  assert.equal(sent.length, 2, `storage viu holder+B, nunca A: ${JSON.stringify(sent)}`);
});

test('C4: falha de storage intercalada com abort nao vaza slot nem tracker', async (t) => {
  let attempts = 0;
  let releaseFail = null;
  const storage = {
    uploadFile() {
      attempts++;
      // Falha tardia: a parte fica em voo até o teste liberar — é essa
      // janela que o abort do cliente precisa intercalar.
      return new Promise((_, reject) => {
        releaseFail = () => reject(new Error('falha de storage simulada (nao-cancel)'));
      });
    },
    async deleteMessages() {},
  };
  const env = makeServer(t, { storage, maxUploads: 1 });
  const port = await env.server.start(0);

  const req = putRequest(port, '/fail-abort.bin');
  req.end(BIG);
  await waitFor(() => attempts >= 1, 'parte em voo');
  await sleep(30);
  const tracker = [...env.server.active.values()].find((x) => x.path === '/fail-abort.bin');
  assert.ok(tracker, 'tracker presente durante a falha');
  const trackerId = tracker.id;
  const before = env.activeIds();

  req.socket.destroy();
  releaseFail?.();
  await waitFor(() => !env.server.active.has(trackerId), 'tracker removido apos falha+abort');
  assert.equal(env.untrackCalls.get(trackerId), 1, 'untrack exatamente 1x');
  assert.equal(env.counts().releaseCalls, 1, 'slot liberado exatamente 1x, sem double-release');
  assert.equal(env.slotsHeld(), 0, 'pool recomposto apos falha intercalada');
  assert.equal(env.cryptoHeld(), 0);
  assert.equal(env.server.active.size, before.size - 1, 'nenhum tracker vazado');
});
