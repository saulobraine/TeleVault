'use strict';
// Regression: heartbeat during the receiving stage must not mask a client
// stalled while the server waits for body bytes. It may only emit while the
// server has local work (disk backpressure / final flush), keeping slow disk
// and slow encryption windows alive.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function makeServer(t, { storage = quickStorage(), progressHeartbeatMs, partSizeMib = 1 } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-recv-hb-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const index = new IndexStore(path.join(dir, 'indice.json'));
  index.load();
  const logs = [];
  const options = {
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    maxUploads: 1,
    getMasterKey: () => Buffer.alloc(32, 0x51),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => partSizeMib,
    log: (...args) => logs.push(args.join(' ')),
  };
  if (progressHeartbeatMs !== undefined) options.progressHeartbeatMs = progressHeartbeatMs;
  const server = new DriveServer(options);
  const port = await server.start(0);
  t.after(async () => { await server.close().catch(() => {}); });
  const root = path.join(dir, 'root');
  await fsp.mkdir(root, { recursive: true });
  return { server, port, dir, root, logs };
}

function captureFrames(t) {
  const frames = [];
  const originalEmit = http.ClientRequest.prototype.emit;
  http.ClientRequest.prototype.emit = function (event, ...args) {
    if (event === 'response' && args[0] && typeof args[0].on === 'function') {
      const res = args[0];
      if (res.statusCode === 200) {
        let buffer = '';
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line.startsWith(': progress')) frames.push(line);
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

class SlowDiskPartStream extends EventEmitter {
  constructor(delayMs) {
    super();
    this._delayMs = delayMs;
    this._scheduled = false;
    this._drained = false;
  }

  write() {
    if (this._drained) return true;
    if (!this._scheduled) {
      this._scheduled = true;
      setTimeout(() => {
        this._drained = true;
        this.emit('drain');
      }, this._delayMs);
    }
    return false;
  }

  end(callback) {
    if (callback) setImmediate(callback);
  }

  destroy() {}
}

test('receiving ocioso aguardando body do cliente: sem heartbeat, idle-timeout dispara', async (t) => {
  const env = await makeServer(t, { progressHeartbeatMs: 30 });
  const frames = captureFrames(t);
  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: env.root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 140,
    backstopMs: 5000,
  });
  const chunk = Buffer.alloc(8192, 0x61);
  let sent = 0;
  // Envia 2 chunks (arma o idle) e nunca termina: cliente trava aguardando.
  const stalledClient = new Readable({
    read() {
      if (sent >= 2) return;
      sent += 1;
      this.push(chunk);
    },
  });
  const started = Date.now();
  await assert.rejects(
    () => bridge._send('PUT', '/cliente-parado.bin', {
      stream: stalledClient,
      headers: { 'Content-Length': String(chunk.length * 4) },
      contentLength: chunk.length * 4,
    }),
    (error) => {
      assert.match(error.message, /sem progresso.*idle timeout/, error.message);
      return true;
    },
  );
  assert.ok(Date.now() - started < 2500, 'idle disparou antes do backstop total');
  assert.match(logs.join('\n'), /\[put-bridge\] idle-timeout/);
  const receivingHeartbeats = frames.filter((line) => /queued receiving/.test(line));
  assert.deepEqual(receivingHeartbeats, [],
    `receiving ocioso não pode emitir heartbeat: ${JSON.stringify(frames)}`);
});

test('receiving com trabalho local lento (backpressure em disco) mantém heartbeat vivo', async (t) => {
  const env = await makeServer(t, { progressHeartbeatMs: 35, partSizeMib: 4 });
  const frames = captureFrames(t);
  const logs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: env.root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: (...args) => logs.push(args.join(' ')),
    idleTimeoutMs: 150,
    backstopMs: 6000,
  });
  const file = path.join(env.root, 'backpressure.bin');
  // 3 MiB em chunks de 64 KiB: o 1º bloco cifrado (~1 MiB) dispara write>
  // backpressure muito antes do alvo de 4 MiB da parte, pausando a recepção
  // enquanto o stream de disco lento (350 ms) não drena.
  const data = crypto.randomBytes(3 * 1024 * 1024);
  await fsp.writeFile(file, data);
  const originalCreateWriteStream = fs.createWriteStream;
  fs.createWriteStream = () => new SlowDiskPartStream(350);
  t.after(() => { fs.createWriteStream = originalCreateWriteStream; });
  let offset = 0;
  const source = new Readable({
    highWaterMark: 64 * 1024,
    read() {
      if (offset >= data.length) {
        this.push(null);
        return;
      }
      const next = Math.min(offset + 64 * 1024, data.length);
      this.push(data.subarray(offset, next));
      offset = next;
    },
  });
  const result = await bridge.uploadFile(file, {
    openStream: async () => ({ stream: source, size: data.length }),
  });
  assert.ok(result.fileId);
  assert.equal(logs.some((line) => /idle-timeout/.test(line)), false,
    `trabalho local em receiving não pode morrer no idle: ${logs.join('\n')}`);
  assert.ok(frames.some((line) => /^: progress queued receiving/.test(line)),
    `heartbeat de receiving esperado durante backpressure: ${JSON.stringify(frames)}`);
});

test('frames reais frequentes com intervalo curto não geram heartbeat entre eles', async (t) => {
  // Frames de activity a cada 10 ms (muito mais rápido que o heartbeat de 50 ms):
  // a janela de 50 ms nunca expira entre dois frames reais, então não há
  // espaço para um heartbeat periódico durante o envio ativo.
  const storage = {
    async uploadFile(_localPath, _name, _caption, onProgress) {
      onProgress?.(0.05);
      for (let i = 1; i <= 10; i++) {
        await sleep(10);
        onProgress?.(i / 10);
      }
      return { msgId: 1, size: 1 };
    },
    async deleteMessages() {},
  };
  const env = await makeServer(t, { storage, progressHeartbeatMs: 50 });
  const frames = captureFrames(t);
  const bridge = new CfApiRemoteBridge({
    syncRootPath: env.root,
    baseUrl: `http://127.0.0.1:${env.port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    idleTimeoutMs: 500,
    backstopMs: 8000,
  });
  const file = path.join(env.root, 'frequente.bin');
  await fsp.writeFile(file, crypto.randomBytes(256 * 1024));
  const result = await bridge.uploadFile(file);
  assert.ok(result.fileId);
  assert.ok(frames.some((line) => /^: progress sending /.test(line)),
    `frames reais de activity esperados: ${JSON.stringify(frames)}`);
  const lastRealProgressIndex = frames.reduce((last, line, index) =>
    /^: progress sending /.test(line) ? index : last, -1);
  const queuedBetweenRealFrames = frames.filter((line, index) =>
    /^: progress queued uploading$/.test(line) && index < lastRealProgressIndex,
  );
  // A heartbeat after the final real byte frame is valid while the durable
  // SendMedia/checkpoint commit is still pending; only a heartbeat interleaved
  // between frequent real frames is redundant and should be suppressed.
  assert.deepEqual(queuedBetweenRealFrames, [],
    `frames reais a cada 10 ms cobrem a janela de 50 ms — sem heartbeat entre frames: ${JSON.stringify(frames)}`);
});
