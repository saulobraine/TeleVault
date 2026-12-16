'use strict';
// Ressalvas do review Logs2 (Watchtower) sobre 3a437cd:
// A) ack por parte lógica só DEPOIS do store.save concluir (ack = persistida).
// B) handle de ack por-request (state.progressAck), nunca ctx compartilhado:
//    2 PUTs concorrentes — o ack de cada um sai só no próprio socket.
// Cliente = CfApiRemoteBridge (consumidor real do ack). O parser HTTP do
// Node funde 100s interinos (só o 1º chega) — o ack por parte vai como
// comentário HTTP ': progress part:i/N' num stream 200 aberto na entrada.
// Contamos frames de progresso por path no socket de cada PUT.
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
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

function createFakeStorage(delayMs = 0) {
  let nextMsgId = 1;
  const messages = new Map();
  return {
    messages,
    async uploadFile(localPath, _displayName, _caption, onProgress, _ref, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (isCancelled && isCancelled()) throw Object.assign(new Error('Envio cancelado'), { code: 'ECONNABORTED' });
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      const msgId = nextMsgId++;
      messages.set(msgId, data);
      return { msgId, size: data.length };
    },
    async deleteMessages(ids) { for (const id of ids) messages.delete(id); },
  };
}

async function makeServer(t, storage) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-order-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x33),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });
  return { srv, port, idx, dir };
}

function makeBridge(baseUrl, syncRoot) {
  return new CfApiRemoteBridge({
    syncRootPath: syncRoot,
    baseUrl,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    idleTimeoutMs: 120,
    backstopMs: 8000,
  });
}

// Conta frames ': progress part:i/N' por conexão do bridge (o bridge não
// expõe o socket; instrumentamos http.ClientRequest.prototype no teste).
function countAcksPerPath(t) {
  const counts = new Map();
  const orig = http.ClientRequest.prototype.emit;
  http.ClientRequest.prototype.emit = function (ev, ...args) {
    if (ev === 'response' && args[0] && typeof args[0].on === 'function') {
      const res = args[0];
      const p = this.path || '?';
      if (res.statusCode === 200) {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line.startsWith(': progress part:')) {
              const arr = counts.get(p) || [];
              arr.push(line.slice(': progress '.length));
              counts.set(p, arr);
            }
          }
        });
      }
    }
    return orig.apply(this, [ev, ...args]);
  };
  t.after(() => { http.ClientRequest.prototype.emit = orig; });
  return counts;
}

test('ressalva B: 2 PUTs concorrentes — ack de cada um so no proprio socket', async (t) => {
  const storage = createFakeStorage(30);
  const { port } = await makeServer(t, storage);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-root-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const fileA = path.join(root, 'a.bin');
  const fileB = path.join(root, 'b.bin');
  fs.writeFileSync(fileA, crypto.randomBytes(256 * 1024));
  fs.writeFileSync(fileB, crypto.randomBytes(256 * 1024));

  const counts = countAcksPerPath(t);
  const bridge = makeBridge(`http://127.0.0.1:${port}`, root);
  // QA5 hardening (P2 CLI-C): sincroniza por EVENTO, não por relógio. Os dois
  // corpos só fluem (openStream) depois que AMBOS os uploads entraram no
  // pipeline — ack inicial e 1º frame por parte ficam no mesmo turno de I/O,
  // nenhum gap >120ms existe por construção. Sem isto, sob lote+
  // concurrency=2 o gap ack->frame ultrapassava os 120ms do teste e o bridge
  // morria no idle (full signature na nota QA-RodadaCLI-C). Assert de frames
  // por socket segue exato; 256KiB = 1 parte lógica/par PUT (partSizeMib=1
  // do rig), então os frames esperados por socket são entrada + part:0/1.
  const { PassThrough } = require('node:stream');
  const started = new Set();
  let releaseBoth = () => {};
  const bothStarted = new Promise((resolve) => { releaseBoth = resolve; });
  const gatedUpload = (absPath) => {
    const body = new PassThrough();
    bothStarted.then(() => body.end(fs.readFileSync(absPath)));
    return {
      expectedIndexVersion: undefined,
      openStream: async () => {
        started.add(absPath);
        if (started.size === 2) releaseBoth();
        return { stream: body, size: fs.statSync(absPath).size };
      },
    };
  };
  const [ra, rb] = await Promise.all([
    bridge.uploadFile(fileA, gatedUpload(fileA)),
    bridge.uploadFile(fileB, gatedUpload(fileB)),
  ]);
  assert.ok(ra.fileId && rb.fileId && ra.fileId !== rb.fileId);

  for (const p of ['/a.bin', '/b.bin']) {
    // entrada (-1/0) + 1 por parte lógica persistida (0 de 1, arquivo 256KiB)
    // NO PRÓPRIO socket — nenhum frame cruzado entre os dois PUTs.
    const got = (counts.get(p) || []).slice().sort();
    assert.deepEqual(got, ['part:-1/0', 'part:0/1'], `frames de ${p}: ${JSON.stringify(counts.get(p))}`);
  }
});

test('ressalva A: save falho nao emite ack por parte (ack = persistida)', async (t) => {
  const storage = createFakeStorage();
  const { port } = await makeServer(t, storage);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-ack-root2-'));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });
  const file = path.join(root, 'save-falha.bin');
  fs.writeFileSync(file, crypto.randomBytes(2 * 1024 * 1024 + 512));

  const origSave = UploadCheckpointStore.prototype.save;
  UploadCheckpointStore.prototype.save = async function () {
    throw Object.assign(new Error('ENOSPC simulado'), { code: 'ENOSPC' });
  };
  t.after(() => { UploadCheckpointStore.prototype.save = origSave; });

  const counts = countAcksPerPath(t);
  const bridge = makeBridge(`http://127.0.0.1:${port}`, root);
  // QA5 hardening (ressalva A): gate de corpo por evento via openStream —
  // o PassThrough libera num setImmediate, então ack de entrada e primeiro
  // frame ficam no mesmo turno de I/O e nenhum gap >120ms (idle do teste)
  // existe entre eles. Sem isto, sob suite cheia o bridge morria no idle
  // antes do erro de save chegar (FULL suite 3abe44b). Asserts intactos:
  // rejeita nomeado pelo save e ZERO ack por parte emitido.
  const { PassThrough } = require('node:stream');
  const gatedBody = new PassThrough();
  setImmediate(() => gatedBody.end(fs.readFileSync(file)));
  await assert.rejects(
    () => bridge.uploadFile(file, {
      openStream: async () => ({ stream: gatedBody, size: fs.statSync(file).size }),
    }),
    /Não consegui salvar checkpoint|500|ENOSPC|progress error/,
  );
  // Só o ack de entrada (-1/0). Nenhum ack por parte: save falho não persiste.
  assert.deepEqual(counts.get('/save-falha.bin') || [], ['part:-1/0'], `frames de /save-falha.bin: ${JSON.stringify(counts.get('/save-falha.bin'))}`);
});
