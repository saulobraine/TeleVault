'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DownloadTransferRegistry } = require('../src/webdav/download-transfer');

function createContext() {
  const active = new Map();
  const controls = new Map();
  const completed = [];
  const errors = [];
  let nextId = 0;
  return {
    active,
    controls,
    completed,
    errors,
    onActivity() {},
    _track(type, name, total, filePath) {
      const tracker = {
        id: `download-${++nextId}`, type, name, total, path: filePath,
        done: 0, started: Date.now(), speedBps: 0, set(value) { this.done = Math.max(this.done, Math.min(value, this.total)); },
      };
      active.set(tracker.id, tracker);
      return tracker;
    },
    _untrack(tracker) {
      active.delete(tracker.id);
      if (tracker.error) errors.push(tracker.error);
    },
    registerTransferControl(id, control) { controls.set(id, control); },
    onTransferComplete(item) { completed.push(item); },
    requestCacheReclaim() {},
  };
}

test('downloads Range do mesmo arquivo compartilham um tracker e contam apenas bytes únicos', async () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 30);
  const first = registry.begin('/arquivo.bin', 'arquivo.bin', 1024, 0, 511);
  const second = registry.begin('/arquivo.bin', 'arquivo.bin', 1024, 256, 767);

  assert.equal(first.tracker, second.tracker);
  first.report(0, 512);
  second.report(256, 768);
  assert.equal(first.tracker.total, 1024);
  assert.equal(first.tracker.done, 768, 'intervalos sobrepostos nao podem duplicar progresso');
  assert.equal(context.active.size, 1);

  const third = registry.begin('/arquivo.bin', 'arquivo.bin', 1024, 768, 1023);
  third.report(768, 1024);
  first.finish();
  second.finish();
  third.finish();

  assert.equal(context.completed.length, 1);
  assert.equal(context.completed[0].done, 1024);
  assert.equal(context.completed[0].total, 1024);
  assert.equal(context.active.size, 0);
});

test('download Range parcial permanece ativo na janela de agregacao e nao gera conclusao artificial', async () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const handle = registry.begin('/parcial.bin', 'parcial.bin', 4096, 0, 511);
  handle.report(0, 512);
  handle.finish();

  assert.equal(context.active.size, 1);
  assert.equal(context.completed.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(context.active.size, 0);
  assert.equal(context.completed.length, 0);
});

test('download Range com erro registra uma falha, nunca uma conclusao', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const handle = registry.begin('/falha.bin', 'falha.bin', 4096, 0, 511);
  handle.report(0, 128);
  handle.finish(new Error('ECONNRESET'));

  assert.equal(context.completed.length, 0);
  assert.equal(context.errors.length, 1);
  assert.match(context.errors[0], /ECONNRESET/);
  assert.equal(context.active.size, 0);
});

test('um item agregado controla todos os GETs ativos do mesmo arquivo', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const first = registry.begin('/pause.bin', 'pause.bin', 1024, 0, 511);
  const second = registry.begin('/pause.bin', 'pause.bin', 1024, 512, 1023);
  let paused = 0;
  let resumed = 0;
  let cancelled = 0;
  first.attachControl({ pause: () => { paused++; return true; }, resume: () => { resumed++; return true; }, cancel: () => { cancelled++; } });
  second.attachControl({ pause: () => { paused++; return true; }, resume: () => { resumed++; return true; }, cancel: () => { cancelled++; } });

  const control = context.controls.get(first.tracker.id);
  assert.equal(control.pause(), true);
  assert.equal(control.resume(), true);
  control.cancel();
  assert.equal(paused, 2);
  assert.equal(resumed, 2);
  assert.equal(cancelled, 2);
  first.finish();
  second.finish();
});


test('GETs Range sequenciais de um arquivo pequeno aparecem como um download e concluem uma vez', async (t) => {
  const crypto = require('node:crypto');
  const fs = require('node:fs/promises');
  const http = require('node:http');
  const os = require('node:os');
  const path = require('node:path');
  const { IndexStore } = require('../src/index-store');
  const { DriveServer } = require('../src/webdav');
  const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-range-aggregate-'));
  t.after(async () => { await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const payload = crypto.randomBytes(1024 * 1024);
  const index = new IndexStore(path.join(directory, 'index.json'));
  index.load();
  index.putFile('/arquivo.bin', { size: payload.length, parts: [{ msgId: 42, size: payload.length }], fileId: 'range-file', wrappedKey: null, mtime: Date.now() });

  const completed = [];
  const server = new DriveServer({
    index,
    storage: {
      async *readRange(_part, start, end) { yield payload.subarray(start, end + 1); },
      async uploadFile() { return { msgId: 1, size: 0 }; },
      async deleteMessages() {},
    },
    tmpDir: path.join(directory, 'tmp'),
    token: 'token',
    getMasterKey: () => null,
    getVaultEpoch: () => 1,
    onTransferComplete: (item) => completed.push(item),
  });
  const port = await server.start(0);
  t.after(async () => { await server.close(); });

  async function readRange(start, end) {
    return new Promise((resolve, reject) => {
      const request = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/arquivo.bin',
        headers: { Authorization: 'Bearer token', Range: `bytes=${start}-${end}` },
      }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
      });
      request.on('error', reject);
    });
  }

  const first = await readRange(0, 512 * 1024 - 1);
  assert.equal(first.status, 206);
  assert.equal(first.body.length, 512 * 1024);
  const visible = projectVisibleActivity(server, null);
  assert.equal(visible.length, 1, 'download pequeno deve aparecer imediatamente na projeção');
  assert.equal(visible[0].total, payload.length);
  assert.equal(visible[0].done, 512 * 1024);

  const response = await readRange(512 * 1024, 1024 * 1024 - 1);
  assert.equal(response.status, 206);
  assert.equal(response.body.length, 512 * 1024);

  assert.equal(completed.length, 1, 'todos os ranges do arquivo devem gerar uma única conclusão');
  assert.equal(completed[0].total, payload.length);
  assert.equal(completed[0].done, payload.length);
  assert.equal(server.active.size, 0);
});


test('arquivos diferentes mantem trackers independentes', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const first = registry.begin('/a.bin', 'a.bin', 512);
  const second = registry.begin('/b.bin', 'b.bin', 512);
  assert.notEqual(first.tracker.id, second.tracker.id);
  first.report(0, 512);
  second.report(0, 256);
  first.finish();
  second.finish();
  assert.equal(context.completed.length, 1);
  assert.equal(context.completed[0].path, '/a.bin');
  assert.equal(context.active.size, 1, 'download parcial B continua ativo durante a janela de agregacao');
});


test('pause de um download agregado continua aplicado a um GET Range que entra depois', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const first = registry.begin('/pause-late.bin', 'pause-late.bin', 1024);
  let paused = 0;
  first.attachControl({ pause: () => { paused++; return true; }, resume: () => true, cancel() {} });
  context.controls.get(first.tracker.id).pause();
  first.finish();

  const second = registry.begin('/pause-late.bin', 'pause-late.bin', 1024);
  second.attachControl({ pause: () => { paused++; return true; }, resume: () => true, cancel() {} });
  assert.equal(paused, 2, 'o novo Range deve herdar o estado pausado da transferência');
  context.controls.get(second.tracker.id).cancel();
  second.finish();
  assert.equal(context.active.size, 0);
});


test('novo GET apos cancelamento preserva o tracker antigo ate liquidar o Range anterior', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const cancelled = registry.begin('/cancel-retry.bin', 'cancel-retry.bin', 1024);
  cancelled.attachControl({ cancel() {} });
  context.controls.get(cancelled.tracker.id).cancel();

  const retry = registry.begin('/cancel-retry.bin', 'cancel-retry.bin', 1024);
  assert.notEqual(retry.tracker.id, cancelled.tracker.id);
  assert.equal(context.active.size, 2, 'a tentativa antiga ainda esta em voo e nao pode desaparecer do tracker');
  cancelled.finish();
  assert.equal(context.active.size, 1, 'o tracker antigo sai somente depois que o Range antigo termina');
  retry.report(0, 1024);
  retry.finish();
  assert.equal(context.completed.length, 1);
  assert.equal(context.completed[0].id, retry.tracker.id);
  assert.equal(context.active.size, 0);
});

test('novo GET apos falha nao remove trackers de outros Ranges antigos ainda em voo', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const failed = registry.begin('/failed-retry.bin', 'failed-retry.bin', 1024);
  const pending = registry.begin('/failed-retry.bin', 'failed-retry.bin', 1024);
  failed.finish(new Error('ECONNRESET'));

  const retry = registry.begin('/failed-retry.bin', 'failed-retry.bin', 1024);
  assert.notEqual(retry.tracker.id, failed.tracker.id);
  assert.equal(context.active.size, 2, 'tracker falho com outro Range ativo deve permanecer visivel ate liquidar');
  pending.finish();
  assert.equal(context.active.size, 1);
  assert.equal(context.errors.length, 1);
  retry.report(0, 1024);
  retry.finish();
  assert.equal(context.completed.length, 1);
  assert.equal(context.completed[0].id, retry.tracker.id);
  assert.equal(context.active.size, 0);
});


test('Range abortado nao vira conclusão mesmo quando seus bytes cobrem o arquivo', () => {
  const context = createContext();
  const registry = new DownloadTransferRegistry(context, 20);
  const handle = registry.begin('/abort.bin', 'abort.bin', 512);
  handle.report(0, 512);
  handle.finish(null, true);
  assert.equal(context.completed.length, 0);
  assert.equal(context.active.size, 0);
});


test('falha no callback de conclusão nao deixa o tracker agregado vazando', () => {
  const context = createContext();
  context.onTransferComplete = () => { throw new Error('completion callback failed'); };
  const registry = new DownloadTransferRegistry(context, 20);
  const handle = registry.begin('/callback-fail.bin', 'callback-fail.bin', 512);
  handle.report(0, 512);
  assert.throws(() => handle.finish(), /completion callback failed/);
  assert.equal(context.active.size, 0);
});
