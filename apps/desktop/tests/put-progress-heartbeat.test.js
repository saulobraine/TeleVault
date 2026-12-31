'use strict';
// Regression: o heartbeat de progresso do servidor precisa cobrir toda a fase
// de envio (fila, preparo, uploadFile/fallback lento, retry-park), não só a
// espera por slot. Sem frame periódico o CfApi bridge mata o PUT vivo no
// idle-timeout; sem progresso real o idle ainda precisa disparar e o heartbeat
// precisa ser limpo em sucesso/erro/cancelamento.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { Readable } = require('node:stream');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function makeServer(t, { storage, maxUploads = 1, progressHeartbeatMs, ...extraOptions } = {}) {
  return (async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-put-hb-'));
    t.after(async () => { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const index = new IndexStore(path.join(dir, 'indice.json'));
    index.load();
    const logs = [];
    const options = {
      index,
      storage,
      tmpDir: path.join(dir, 'tmp'),
      token: 'tok',
      maxUploads,
      getMasterKey: () => Buffer.alloc(32, 0x51),
      getVaultEpoch: () => 1,
      getPartSizeMib: () => 1,
      log: (...args) => logs.push(args.join(' ')),
      ...extraOptions,
    };
    if (progressHeartbeatMs !== undefined) options.progressHeartbeatMs = progressHeartbeatMs;
    const server = new DriveServer(options);
    const port = await server.start(0);
    t.after(async () => { await server.close().catch(() => {}); });
    return { server, port, dir, logs };
  })();
}

function makeRoot(t, dir) {
  return (async () => {
    const root = path.join(dir, 'root');
    await fsp.mkdir(root, { recursive: true });
    t.after(async () => { await fsp.rm(root, { recursive: true, force: true }).catch(() => {}); });
    return root;
  })();
}

function captureFrames(t) {
  const frames = new Map();
  const originalEmit = http.ClientRequest.prototype.emit;
  http.ClientRequest.prototype.emit = function (event, ...args) {
    if (event === 'response' && args[0] && typeof args[0].on === 'function') {
      const res = args[0];
      const route = this.path || '?';
      if (res.statusCode === 200) {
        let buffer = '';
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line.startsWith(': progress')) {
              const list = frames.get(route) || [];
              list.push(line);
              frames.set(route, list);
            }
            newline = buffer.indexOf('\n');
          }
        });
      }
    }
    return originalEmit.apply(this, [event, ...args]);
  };
  t.after(() => { http.ClientRequest.prototype.emit = originalEmit; });
  return frames;
}

function quickStorage() {
  let nextMsgId = 1;
  return {
    async uploadFile(_localPath, _name, _caption, onProgress) {
      onProgress?.(1);
      return { msgId: nextMsgId++, size: 1 };
    },
    async deleteMessages() {},
  };
}

function smallChunkSource(data, chunkSize = 8192) {
  let offset = 0;
  return new Readable({
    highWaterMark: chunkSize,
    read() {
      if (offset >= data.length) {
        this.push(null);
        return;
      }
      const next = Math.min(offset + chunkSize, data.length);
      this.push(data.subarray(offset, next));
      offset = next;
    },
  });
}

function delayedStorage(delayMs) {
  let nextMsgId = 1;
  return {
    async uploadFile(localPath, _name, _caption, onProgress) {
      await sleep(delayMs);
      onProgress?.(1);
      const data = await fsp.readFile(localPath);
      return { msgId: nextMsgId++, size: data.length };
    },
    async deleteMessages() {},
  };
}

function installHeartbeatSpy(intervalMs) {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const pending = new Set();
  let scheduled = 0;
  global.setInterval = function patchedSetInterval(callback, delay, ...args) {
    if (delay !== intervalMs) return originalSetInterval.call(global, callback, delay, ...args);
    scheduled++;
    const handle = originalSetInterval.call(global, callback, delay, ...args);
    pending.add(handle);
    return handle;
  };
  global.clearInterval = function patchedClearInterval(handle) {
    pending.delete(handle);
    return originalClearInterval.call(global, handle);
  };
  return {
    pending,
    scheduled: () => scheduled,
    reset() { pending.clear(); scheduled = 0; },
    restore() {
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
    },
  };
}

test('heartbeat de upload ativo renova idle e evita corte durante espera longa', async (t) => {
  const storage = delayedStorage(900);
  const env = await makeServer(t, { storage, maxUploads: 1, progressHeartbeatMs: 50 });
  const root = await makeRoot(t, env.dir);
  const file = path.join(root, 'lento.bin');
  await fsp.writeFile(file, crypto.randomBytes(256 * 1024));

  const frames = captureFrames(t);
  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 300,
    backstopMs: 8000,
  });

  const result = await bridge.uploadFile(file);
  assert.ok(result.fileId);
  assert.equal(logs.some((line) => /idle-timeout/.test(line)), false,
    'heartbeat de upload ativo deve impedir o idle-timeout durante a espera longa');
  const list = frames.get('/lento.bin') || [];
  assert.ok(list.some((line) => /^: progress queued (?!waiting-slot|slot-acquired)/.test(line)),
    `frame periódico de heartbeat esperado durante o envio ativo: ${JSON.stringify(list)}`);
  const partAcks = list.filter((line) => /^: progress part:/.test(line)).sort();
  assert.deepEqual(partAcks, [': progress part:-1/0', ': progress part:0/1'],
    'heartbeat não pode fingir ack de parte persistida');
});

test('heartbeat cobre retry-park sem fingir ack de parte persistida', async (t) => {
  const storage = {
    async uploadFile() { throw new Error('falha-park'); },
    async deleteMessages() {},
  };
  const env = await makeServer(t, {
    storage,
    progressHeartbeatMs: 30,
    allowPartRetryPark: true,
    partRetryParkMs: 250,
  });
  const root = await makeRoot(t, env.dir);
  const file = path.join(root, 'park.bin');
  await fsp.writeFile(file, crypto.randomBytes(256 * 1024));

  const frames = captureFrames(t);
  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 150,
    backstopMs: 4000,
  });
  await assert.rejects(() => bridge.uploadFile(file), /falha-park|progress error/);
  assert.equal(logs.some((line) => /idle-timeout/.test(line)), false,
    'heartbeat de retry-park deve manter o PUT vivo até o timeout do park');
  const list = frames.get('/park.bin') || [];
  assert.ok(list.includes(': progress queued retry-park'),
    `frame de espera do retry-park esperado: ${JSON.stringify(list)}`);
  const partAcks = list.filter((line) => /^: progress part:/.test(line)).sort();
  assert.deepEqual(partAcks, [': progress part:-1/0'],
    'parte que falhou no envio não pode receber ack de persistida');
});

test('idle-timeout ainda dispara quando não há nenhum progresso/ack/frame', async (t) => {
  const silent = http.createServer((req) => { req.resume(); });
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { silent.closeAllConnections(); silent.close(resolve); }));

  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: os.tmpdir(),
    baseUrl: `http://127.0.0.1:${silent.address().port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 150,
    backstopMs: 5000,
  });
  const body = Buffer.alloc(3 * 8192, 0x61);
  let sent = 0;
  const source = new (require('node:stream').Readable)({
    read() {
      if (sent >= 3) return;
      sent++;
      setTimeout(() => this.push(body.subarray((sent - 1) * 8192, sent * 8192)), 10);
    },
  });
  const started = Date.now();
  await assert.rejects(
    () => bridge._send('PUT', '/silencioso.bin', {
      stream: source,
      headers: { 'Content-Length': String(body.length) },
      contentLength: body.length,
    }),
    (error) => {
      assert.match(error.message, /sem progresso.*idle timeout/, error.message);
      return true;
    },
  );
  assert.ok(Date.now() - started < 4000, 'idle disparou antes do backstop total');
  assert.match(logs.join('\n'), /\[put-bridge\] idle-timeout/);
});

test('heartbeat é limpo após sucesso/erro/cancelamento', async (t) => {
  const HEARTBEAT_MS = 41;
  const spy = installHeartbeatSpy(HEARTBEAT_MS);
  t.after(() => spy.restore());
  const assertStopped = async (label) => {
    assert.ok(spy.scheduled() > 0, `${label}: heartbeat deveria ter sido agendado com o intervalo configurado`);
    const scheduledAtEnd = spy.scheduled();
    await sleep(HEARTBEAT_MS * 3);
    assert.equal(spy.pending.size, 0, `${label}: nenhum timer de heartbeat pode permanecer pendente`);
    assert.equal(spy.scheduled(), scheduledAtEnd, `${label}: heartbeat não pode se reagendar após parar`);
  };

  try {
    // Sucesso
    let env = await makeServer(t, {
      storage: {
        async uploadFile(localPath) {
          const data = await fsp.readFile(localPath);
          return { msgId: 1, size: data.length };
        },
        async deleteMessages() {},
      },
      progressHeartbeatMs: HEARTBEAT_MS,
    });
    let root = await makeRoot(t, env.dir);
    const okFile = path.join(root, 'ok.bin');
    await fsp.writeFile(okFile, crypto.randomBytes(128 * 1024));
    let bridge = new CfApiRemoteBridge({
      syncRootPath: root,
      baseUrl: `http://127.0.0.1:${env.port}`,
      token: 'tok',
      send: async () => ({ ok: true }),
      log: () => {},
      idleTimeoutMs: 2000,
      backstopMs: 8000,
    });
    await bridge.uploadFile(okFile);
    await assertStopped('sucesso');

    // Erro
    spy.reset();
    env = await makeServer(t, {
      storage: {
        async uploadFile() { throw new Error('falha-heartbeat'); },
        async deleteMessages() {},
      },
      progressHeartbeatMs: HEARTBEAT_MS,
    });
    root = await makeRoot(t, env.dir);
    bridge = new CfApiRemoteBridge({
      syncRootPath: root,
      baseUrl: `http://127.0.0.1:${env.port}`,
      token: 'tok',
      send: async () => ({ ok: true }),
      log: () => {},
      idleTimeoutMs: 2000,
      backstopMs: 8000,
    });
    const failFile = path.join(root, 'erro.bin');
    await fsp.writeFile(failFile, crypto.randomBytes(128 * 1024));
    await assert.rejects(() => bridge.uploadFile(failFile), /falha-heartbeat|progress error/);
    await assertStopped('erro');

    // Cancelamento do cliente durante upload ativo
    spy.reset();
    let releaseStarted;
    const uploadStarted = new Promise((resolve) => { releaseStarted = resolve; });
    const cancelStorage = {
      uploadFile(_localPath, _name, _caption, _progress, _ref, isCancelled) {
        releaseStarted();
        return new Promise((_resolve, reject) => {
          const onCancelled = () => reject(Object.assign(new Error('cancelado'), { code: 'ECONNABORTED' }));
          if (typeof isCancelled?.onCancel === 'function') isCancelled.onCancel(onCancelled);
        });
      },
      async deleteMessages() {},
    };
    env = await makeServer(t, { storage: cancelStorage, progressHeartbeatMs: HEARTBEAT_MS });
    const body = Buffer.alloc(512 * 1024, 0x33);
    const req = http.request({
      host: '127.0.0.1',
      port: env.port,
      path: '/cancel.bin',
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': body.length, Expect: '100-continue' },
    });
    req.on('error', () => {});
    req.end(body);
    await uploadStarted;
    req.destroy();
    await waitFor(() => env.server.active.size === 0, 'cleanup after cancel');
    await assertStopped('cancelamento');
  } finally {
    spy.restore();
  }
});

test('cancelamento do cliente interrompe upload e libera slot', async (t) => {
  const uploads = [];
  let signalSecondStarted;
  const secondStarted = new Promise((resolve) => { signalSecondStarted = resolve; });
  let cancelledListenerCalls = 0;
  let callableAtCancel = null;
  const deletedIds = [];
  const storage = {
    async uploadFile(_filePath, displayName, _caption, _progress, _ref, isCancelled) {
      uploads.push(displayName);
      if (uploads.length === 1) return { msgId: 101, size: 1 };
      signalSecondStarted();
      return new Promise((_resolve, reject) => {
        const onCancelled = () => {
          cancelledListenerCalls++;
          callableAtCancel = typeof isCancelled === 'function' ? isCancelled() : null;
          reject(Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' }));
        };
        if (isCancelled?.()) { onCancelled(); return; }
        if (typeof isCancelled?.onCancel === 'function') isCancelled.onCancel(onCancelled);
      });
    },
    async deleteMessages(ids) { deletedIds.push(...ids); },
  };
  const env = await makeServer(t, { storage, maxUploads: 1, progressHeartbeatMs: 41 });
  const body = Buffer.alloc(2 * 1024 * 1024, 0x5a); // 2 partes lógicas de 1 MiB
  const req = http.request({
    host: '127.0.0.1',
    port: env.port,
    path: '/cancel.bin',
    method: 'PUT',
    headers: { Authorization: 'Bearer tok', 'Content-Length': body.length },
  });
  req.on('error', () => {});
  req.end(body);

  await secondStarted;
  assert.equal(env.server.uploads._slots.length, 1, 'slot ocupado durante o upload');
  assert.equal(env.server.uploads.cryptoInFlight, 0, 'licença de cripto já liberada');
  assert.ok([...env.server.active.values()].some((tracker) => tracker.path === '/cancel.bin'));

  req.destroy(); // cliente cancela o PUT
  await waitFor(
    () => env.server.active.size === 0
      && env.server.uploads._slots.length === 0,
    'upload cancelado e slot liberado',
  );

  assert.ok(cancelledListenerCalls >= 1, 'isCancelled.onCancel deve acordar o upload em andamento');
  assert.equal(callableAtCancel, true, 'isCancelled() deve responder true no cancelamento');
  assert.equal(env.server.uploads._slots.length, 0, 'slot liberado no finally');
  assert.equal(env.server.uploads.cryptoInFlight, 0, 'licença de cripto sem vazamento');
  assert.equal(env.server.active.size, 0, 'nenhum tracker vazado');
  assert.equal(deletedIds.includes(101), false, 'cancelamento preserva a parte confirmada sem apagar no Telegram');
  assert.ok(env.logs.some((line) => line.includes('cancelamento-preserva-progresso')), 'a preservação do checkpoint deve ser registrada');
});

test('falha de upload preserva as partes e encerra o stream com o frame de erro', async (t) => {
  let uploadCalls = 0;
  let deletedCalls = 0;
  const deletedIds = [];
  const storage = {
    async uploadFile(_localPath, _name, _caption, onProgress) {
      uploadCalls += 1;
      if (uploadCalls === 1) {
        onProgress?.(1);
        return { msgId: 1, size: 1 };
      }
      throw Object.assign(new Error('falha-abort-cleanup'), { code: 'ECONNABORTED' });
    },
    async deleteMessages(ids) {
      deletedCalls++;
      deletedIds.push(...ids);
      await sleep(350);
    },
  };
  const env = await makeServer(t, { storage, progressHeartbeatMs: 35 });
  const root = await makeRoot(t, env.dir);
  const file = path.join(root, 'cleanup.bin');
  const body = crypto.randomBytes(1536 * 1024); // 2 partes lógicas de 1 MiB
  await fsp.writeFile(file, body);
  const frames = captureFrames(t);
  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 140,
    backstopMs: 8000,
  });
  await assert.rejects(
    () => bridge.uploadFile(file, {
      openStream: async () => ({ stream: smallChunkSource(body), size: body.length }),
    }),
    /falha-abort-cleanup/,
  );
  assert.equal(deletedCalls, 0, 'falha não deve apagar partes confirmadas');
  assert.equal(logs.some((line) => /idle-timeout/.test(line)), false, 'falha não deve ser mascarada por idle-timeout');
  assert.deepEqual(deletedIds, [], 'ECONNABORTED preserva as partes confirmadas');
  assert.ok(env.logs.some((line) => line.includes('cancelamento-preserva-progresso')), 'preservação do checkpoint registrada');
  const list = frames.get('/cleanup.bin') || [];
  assert.equal(list[list.length - 1], ': progress error falha-abort-cleanup',
    'frame de erro terminal deve ser o último e o heartbeat não pode emitir depois dele');
});

test('heartbeat cobre flushQueuedOrphanParts antes de abrir o upload', async (t) => {
  const env = await makeServer(t, { storage: quickStorage(), progressHeartbeatMs: 35 });
  const root = await makeRoot(t, env.dir);
  const file = path.join(root, 'flush.bin');
  await fsp.writeFile(file, crypto.randomBytes(128 * 1024));
  const fastBridge = (idleTimeoutMs) => new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    idleTimeoutMs,
    backstopMs: 8000,
  });
  const originalRecord = OrphanDeleteJournal.prototype.record;
  let recordCalls = 0;
  OrphanDeleteJournal.prototype.record = async function patchedRecord(parts) {
    recordCalls += 1;
    if (recordCalls === 2 || recordCalls === 3) throw new Error('journal-indisponivel-teste');
    if (recordCalls === 4) await sleep(350);
    return originalRecord.call(this, parts);
  };
  t.after(() => { OrphanDeleteJournal.prototype.record = originalRecord; });

  // 1º upload cria o arquivo; 2º substitui: pós-commit falha ao jornalizar as
  // partes antigas (call 2) e o flush do finally também falha (call 3),
  // mantendo a entrada na fila de órfãos em memória.
  await fastBridge(3000).uploadFile(file);
  await fastBridge(3000).uploadFile(file);
  await sleep(50);
  assert.equal(recordCalls, 3, 'journal pós-commit e flush do finally devem falhar e manter os órfãos enfileirados');

  // 3º upload (outro path) dispara flushQueuedOrphanParts lento (350ms)
  const thirdFile = path.join(root, 'flush-terceiro.bin');
  const body = crypto.randomBytes(256 * 1024);
  await fsp.writeFile(thirdFile, body);
  const frames = captureFrames(t);
  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 140,
    backstopMs: 8000,
  });
  const result = await bridge.uploadFile(thirdFile, {
    openStream: async () => ({ stream: smallChunkSource(body), size: body.length }),
  });
  assert.ok(result.fileId);
  assert.equal(logs.some((line) => /idle-timeout/.test(line)), false,
    `flush lento de órfãos não pode morrer no idle: ${logs.join('\n')}`);
  assert.equal(recordCalls >= 4, true,
    `journal flush lento deve ter tentado 4+ vezes: ${recordCalls}`);
  const list = frames.get('/flush-terceiro.bin') || [];
  assert.ok(list.some((line) => /^: progress queued orphan-cleanup/.test(line)),
    `heartbeat durante flushQueuedOrphanParts esperado: ${JSON.stringify(list)}`);
});
