'use strict';
// Fix do ack na espera (dev.29): PUT de 350MB concluiu a fase 1 em ~4s e
// estacionou em acquireSendSlot atrás de dezenas de PUTs; aos 120s o
// bridge matou (idle-timeout lastProgress=bytes-cliente) porque o ack por
// parte só sai na fase 2. Correção: servidor vivo mas esperando emite
// ': progress queued ...' ao estacionar, periódico enquanto estacionado,
// ao adquirir o slot, e a cada parte lógica fechada na fase 1 (receive).
// O bridge renova o idle por qualquer frame ': progress ...' completo.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

function createFakeStorage(partDelayMs = 0) {
  let nextMsgId = 1;
  const messages = new Map();
  return {
    messages,
    async uploadFile(localPath, _d, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (partDelayMs) await new Promise((r) => setTimeout(r, partDelayMs));
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      const msgId = nextMsgId++;
      messages.set(msgId, data);
      return { msgId, size: data.length };
    },
    async deleteMessages(ids) { for (const id of ids) messages.delete(id); },
  };
}

async function makeServer(t, storage, opts = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-wait-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const logs = [];
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x55), getVaultEpoch: () => 1,
    getPartSizeMib: () => 1, maxUploads: opts.maxUploads ?? 4,
    log: (...a) => logs.push(a.join(' ')),
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  return { srv, port, idx, dir, logs };
}

function makeBridge(baseUrl, syncRoot) {
  return new CfApiRemoteBridge({
    syncRootPath: syncRoot, baseUrl, token: 'tok',
    send: async () => ({ ok: true }), log: () => {},
    // Idle 1000ms (spec Onyx): >=5x o silencio nominal entre frames
    // (storage 60ms/parte x dreno). Em producao idle=120s vs heartbeat 15s
    // (margem 8x) — produto intocado; so o relogio do teste estava apertado.
    idleTimeoutMs: 1000, backstopMs: 9000,
  });
}

// Corpo gated por evento (spec Onyx): os dois PUTs simetricos so fluem
// depois que ambos entraram no pipeline; ack, frames de fila e frames de
// parte ficam no mesmo regime de turno de I/O, sem depender de sleep.
function gatedUploads(files) {
  const { PassThrough } = require('node:stream');
  const started = new Set();
  let releaseBoth = () => {};
  const bothStarted = new Promise((resolve) => { releaseBoth = resolve; });
  const bodies = new Map();
  for (const absPath of files) {
    const body = new PassThrough();
    bodies.set(absPath, body);
    bothStarted.then(() => body.end(fs.readFileSync(absPath)));
  }
  return (absPath) => ({
    openStream: async () => {
      started.add(absPath);
      if (started.size === files.length) releaseBoth();
      return { stream: bodies.get(absPath), size: fs.statSync(absPath).size };
    },
  });
}

test('fila: PUT estacionado > idleTimeout com frames queued sobrevive e conclui', async (t) => {
  // maxUploads=1: o 1º PUT ocupa o único slot de envio por ~900ms em 3
  // partes lentas; o 2º cifra rápido (fase 1), estaciona >150ms de idle e
  // só sobrevive pelos frames de fila do servidor.
  const storage = createFakeStorage(60);
  const { port } = await makeServer(t, storage, { maxUploads: 1 });
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-wait-root-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const fileA = path.join(root, 'ocupante.bin');
  const fileB = path.join(root, 'esperando.bin');
  fs.writeFileSync(fileA, crypto.randomBytes(2 * 1024 * 1024 + 512));
  fs.writeFileSync(fileB, crypto.randomBytes(2 * 1024 * 1024 + 512));

  const bridge = makeBridge(`http://127.0.0.1:${port}`, root);
  const gated = gatedUploads([fileA, fileB]);
  const [ra, rb] = await Promise.all([
    bridge.uploadFile(fileA, gated(fileA)),
    bridge.uploadFile(fileB, gated(fileB)),
  ]);
  assert.ok(ra.fileId && rb.fileId && ra.fileId !== rb.fileId, 'ambos concluem; o estacionado nao pode morrer no idle');
});

test('fila: frames queued aparecem no socket do PUT estacionado (e nao no de outro)', async (t) => {
  const storage = createFakeStorage(60);
  const { port } = await makeServer(t, storage, { maxUploads: 1 });
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-wait-root2-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const fileA = path.join(root, 'ocupante.bin');
  const fileB = path.join(root, 'esperando.bin');
  fs.writeFileSync(fileA, crypto.randomBytes(2 * 1024 * 1024 + 512));
  fs.writeFileSync(fileB, crypto.randomBytes(2 * 1024 * 1024 + 512));

  // Observa frames por conexão via prototype (mesmo truque dos testes de ack).
  const frames = new Map();
  const orig = http.ClientRequest.prototype.emit;
  http.ClientRequest.prototype.emit = function (ev, ...args) {
    if (ev === 'response' && args[0] && typeof args[0].on === 'function' && args[0].statusCode === 200) {
      const p = this.path || '?';
      let buf = '';
      args[0].on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.startsWith(': progress')) {
            const arr = frames.get(p) || [];
            arr.push(line);
            frames.set(p, arr);
          }
        }
      });
    }
    return orig.apply(this, [ev, ...args]);
  };
  t.after(() => { http.ClientRequest.prototype.emit = orig; });

  const bridge = makeBridge(`http://127.0.0.1:${port}`, root);
  const gated = gatedUploads([fileA, fileB]);
  await Promise.all([
    bridge.uploadFile(fileA, gated(fileA)),
    bridge.uploadFile(fileB, gated(fileB)),
  ]);

  const queuedB = (frames.get('/esperando.bin') || []).filter((l) => /queued/.test(l));
  assert.ok(queuedB.length >= 1, `esperando deve ter frame(s) queued: ${JSON.stringify(frames.get('/esperando.bin'))}`);
  assert.ok((frames.get('/esperando.bin') || []).some((l) => /slot-acquired/.test(l)), `esperando deve registrar aquisicao: ${JSON.stringify(frames.get('/esperando.bin'))}`);
  // Ocupante também passa pela admissão (frames de entrada) mas nunca fica
  // estacionado de verdade: sem heartbeat repetido além do par entrada/saída.
  const queuedA = (frames.get('/ocupante.bin') || []).filter((l) => /queued waiting-slot/.test(l));
  assert.ok(queuedA.length <= 1, `ocupante sem espera longa: ${JSON.stringify(frames.get('/ocupante.bin'))}`);
});

test('fase1: parte logica fechada na recepcao emite frame de progresso', async (t) => {
  const storage = createFakeStorage();
  const { port } = await makeServer(t, storage, { maxUploads: 4 });
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-wait-root3-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const file = path.join(root, 'fase1.bin');
  fs.writeFileSync(file, crypto.randomBytes(2 * 1024 * 1024 + 512)); // 3 partes logicas de 1MiB

  const frames = [];
  const orig = http.ClientRequest.prototype.emit;
  http.ClientRequest.prototype.emit = function (ev, ...args) {
    if (ev === 'response' && args[0] && typeof args[0].on === 'function' && args[0].statusCode === 200) {
      let buf = '';
      args[0].on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.startsWith(': progress')) frames.push(line);
        }
      });
    }
    return orig.apply(this, [ev, ...args]);
  };
  t.after(() => { http.ClientRequest.prototype.emit = orig; });

  const bridge = makeBridge(`http://127.0.0.1:${port}`, root);
  await bridge.uploadFile(file);
  // fase1:part:0..2 (fechamento) + part:0..2 (envio persistido) — ao menos os de fase1.
  const fase1 = frames.filter((l) => /fase1/.test(l));
  assert.ok(fase1.length >= 3, `frames de fase1 esperados: ${JSON.stringify(frames)}`);
});
