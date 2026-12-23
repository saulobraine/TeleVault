'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Api } = require('telegram');
const { CustomFile } = require('telegram/client/uploads');
const { TelegramStorage } = require('../src/telegram');
const { MediaDcConnectionPool } = require('../src/telegram/media-dc-pool');
const { UPLOAD_CONCURRENCY, UPLOAD_PART_SIZE, LARGE_FILE_THRESHOLD } = require('../src/telegram/protocol');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Sobe um gate global sobre um único sender multiplexado, com cadência mínima
// para o teste correr rápido.
function installPool(tg, sender) {
  let resolved = 0;
  tg._mediaPool = new MediaDcConnectionPool({
    client: { getSender: async () => { resolved += 1; return sender; } },
    lanes: UPLOAD_CONCURRENCY,
    minIntervalMs: 0,
    startIntervalMs: 0,
    jitterMs: 0,
  });
  return () => resolved;
}

// Verifica a fila contínua do upload em lanes: distribui as partes entre as
// lanes, envia cada índice exatamente uma vez e reconstrói o arquivo.
test('_uploadParts distribui as partes nas lanes e reconstrói o arquivo', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const buf = randomBytes(9 * 512 * 1024 + 7); // 10 partes de 512 KiB (caminho SaveFilePart, < 10 MiB)
    const p = path.join(dir, 'x.bin');
    await writeFile(p, buf);

    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const recebidas = [];
    let active = 0;
    let maxActive = 0;
    const sender = {
      isConnected: () => true,
      async send(req) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(3);
        active -= 1;
        recebidas.push(req);
      },
    };
    const sendersResolvidos = installPool(tg, sender);

    let ultimaFrac = -1;
    const stats = {};
    const file = await tg._uploadParts(p, buf.length, 'x.bin', (f) => {
      assert.ok(f >= ultimaFrac && f <= 1);
      ultimaFrac = f;
    }, stats);

    const total = Math.ceil(buf.length / (512 * 1024));
    assert.equal(stats.partSize, 512 * 1024);
    assert.equal(stats.partCount, total);
    assert.ok(file instanceof Api.InputFile);
    assert.equal(file.parts, total);
    assert.equal(recebidas.length, total);
    assert.equal(maxActive, UPLOAD_CONCURRENCY); // cap de concorrência por arquivo == gate
    assert.equal(sendersResolvidos(), 1); // um único sender multiplexado (sem AUTH_KEY_DUPLICATED)
    assert.deepEqual(recebidas.map((r) => r.filePart).sort((a, b) => a - b), [...Array(total).keys()]);
    const montado = Buffer.concat(recebidas.slice().sort((a, b) => a.filePart - b.filePart).map((r) => r.bytes));
    assert.deepEqual(montado, buf);
    assert.equal(ultimaFrac, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts rejeita tamanho divergente antes de enviar parte truncada', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'short.bin');
    await writeFile(p, randomBytes(100));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const enviados = [];
    installPool(tg, { isConnected: () => true, async send(req) { enviados.push(req); } });
    await assert.rejects(() => tg._uploadParts(p, 100 + 5000, 'short.bin', null), /tamanho esperado=5100, atual=100/);
    assert.equal(enviados.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_tryParallelUpload propaga rejeição permanente do MessagePacker sem fallback', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  tg._uploadParts = async () => { throw new Error('Request Payload is too big'); };
  await assert.rejects(
    () => tg._tryParallelUpload('ignored.bin', 1, 'ignored.bin'),
    /Request Payload is too big/,
  );
});

test('uploadFile não usa fallback de conexão única para falha de transporte', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'f.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    tg._uploadParts = async () => { throw Object.assign(new Error('host is unreachable'), { code: 'EHOSTUNREACH' }); };
    let fallbackCalls = 0;
    tg.client = { sendFile: async () => { fallbackCalls++; return { id: 99 }; } };
    await assert.rejects(() => tg.uploadFile(p, 'f.bin'), (error) => error.code === 'EHOSTUNREACH');
    assert.equal(fallbackCalls, 0, 'não mascara a indisponibilidade com uma segunda estratégia de rede');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('uploadFile envia fallback sequencial pelo caminho protegido _sendMedia', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'fallback.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    const pool = { laneCount: 3 };
    const owner = { id: 'primary', name: 'Principal', token: null, isPrimary: true, pool, client: { uploadFile: async () => ({ size: 64 }) } };
    tg._botPoolFor = () => ({ acquireEntry: async () => owner, releaseEntry() {} });
    tg._tryParallelUpload = async () => null;
    let args;
    tg._sendMedia = async (...received) => { args = received; return { id: 43 }; };

    const result = await tg.uploadFile(p, 'fallback.bin', 'caption', () => {}, undefined, undefined, undefined, 'stable-fallback-op');

    assert.equal(result.msgId, 43);
    assert.equal(args[0], tg.peer);
    assert.ok(args[1] instanceof CustomFile);
    assert.equal(args[1].name, 'fallback.bin');
    assert.equal(args[2], 'caption');
    assert.equal(args[3], 'fallback.bin');
    assert.equal(args[4].operationId, 'stable-fallback-op');
    assert.equal(args[7], owner);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('uploadFile cai no caminho padrão quando o upload paralelo falha', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'f.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    tg._uploadParts = async () => { throw new Error('pool falhou'); };
    let chamadas = 0;
    let ultimo = null;
    tg.client = {
      uploadFile: async (opts) => { chamadas++; ultimo = opts; return { size: 64 }; },
      invoke: async () => ({}),
      getResponseMessage: async () => ({ id: 42 }),
    };
    const r = await tg.uploadFile(p, 'f.bin', 'cap', null);
    assert.equal(r.msgId, 42);
    assert.equal(chamadas, 1);
    assert.ok(ultimo.file instanceof CustomFile);
    assert.equal(ultimo.workers, UPLOAD_CONCURRENCY);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('falha de transporte durante uploadFile de partes nao é confundida com publicação ambígua', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'f.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    tg._tryParallelUpload = async () => null;
    tg._uploadByteBucketFor = () => ({ consume: async () => {} });
    tg.client = {
      uploadFile: async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); },
    };
    await assert.rejects(() => tg.uploadFile(p, 'f.bin'), (error) => {
      assert.notEqual(error.isMediaCommitAmbiguous, true);
      return error.code === 'ECONNRESET';
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts usa InputFileBig e SaveBigFilePart acima de 10 MiB', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const size = 11 * 1024 * 1024; // > LARGE_FILE (10 MiB)
    const p = path.join(dir, 'big.bin');
    await writeFile(p, randomBytes(size));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const recebidas = [];
    installPool(tg, { isConnected: () => true, async send(req) { recebidas.push(req); } });
    const file = await tg._uploadParts(p, size, 'big.bin', null);
    const total = Math.ceil(size / (512 * 1024)); // <100 MiB, nossa parte fixa de 512 KiB
    assert.ok(file instanceof Api.InputFileBig);
    assert.equal(file.parts, total);
    assert.equal(recebidas.length, total);
    assert.ok(recebidas.every((r) => r instanceof Api.upload.SaveBigFilePart));
    assert.ok(recebidas.every((r) => r.fileTotalParts === total));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('uploadFile re-tenta a mídia com o MESMO handle e não re-sobe o arquivo', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'f.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    const handle = { fake: 'handle' };
    tg._uploadParts = async () => handle;
    const recebidos = [];
    tg.client = {
      invoke: async (request) => {
        recebidos.push(request);
        if (recebidos.length === 1) throw Object.assign(new Error('flood'), { seconds: 1 });
        return {};
      },
      getResponseMessage: async () => ({ id: 7 }),
    };
    const r = await tg.uploadFile(p, 'f.bin', 'cap', null);
    assert.equal(r.msgId, 7);
    assert.equal(recebidos.length, 2);
    assert.equal(recebidos[0].randomId.toString(), recebidos[1].randomId.toString());
    assert.ok(!recebidos.some((request) => request.media?.file instanceof CustomFile)); // mesmo handle: nunca re-sobe o arquivo
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts limita SaveFilePart a 512 KiB mesmo com tuning 1024/2048', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const size = 2 * 1024 * 1024 + 17;
    assert.ok(size <= LARGE_FILE_THRESHOLD);
    const p = path.join(dir, 'small.bin');
    await writeFile(p, randomBytes(size));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const recebidas = [];
    installPool(tg, { isConnected: () => true, async send(req) { recebidas.push(req); } });

    for (const partSizeKib of [1024, 2048]) {
      tg.tuning = { ...tg.tuning, partSizeKib };
      recebidas.length = 0;
      const stats = {};
      await tg._uploadParts(p, size, 'small.bin', null, stats);
      assert.equal(stats.partSize, UPLOAD_PART_SIZE);
      assert.equal(stats.partCount, Math.ceil(size / UPLOAD_PART_SIZE));
      assert.equal(recebidas.length, stats.partCount);
      assert.ok(recebidas.every((req) => req instanceof Api.upload.SaveFilePart), 'small files must use SaveFilePart');
      assert.ok(recebidas.every((req) => req.bytes.length <= UPLOAD_PART_SIZE));
      assert.ok(recebidas.every((req) => !(req instanceof Api.upload.SaveBigFilePart)));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts rejeita arquivo acima de 4000 subpartes sem inventar tamanho MTProto inválido', async () => {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  tg._botPoolFor = () => ({ laneCount: 1 });
  await assert.rejects(
    () => tg._uploadParts('arquivo-nao-precisa-existir.bin', 2000 * 1024 * 1024 + 1, 'grande.bin'),
    /limite do Telegram de 4000 partes/,
  );
});

test('tamanho de parte nunca ultrapassa 512 KiB e rejeita mais de 4000 partes', () => {
  const KB = 1024;
  const MAX = 4000;
  const partSize = 512 * KB;
  assert.equal(Math.ceil((2000 * 1024 * KB) / partSize), MAX);
  for (const size of [2000 * 1024 * KB + 1, 2.1 * 1024 ** 3, 2.5 * 1024 ** 3, 4 * 1024 ** 3]) {
    assert.ok(Math.ceil(size / partSize) > MAX, 'não aumenta subparte acima do limite de protocolo');
  }
});

test('patchGramJsRequestState evita TypeError quando MessagePacker chama state.promise.reject', async () => {
  const { RequestState } = require('telegram/network/RequestState');
  const { patchGramJsRequestState } = require('../src/telegram/storage');
  patchGramJsRequestState();
  const state = new RequestState({ getBytes: () => Buffer.alloc(4) });
  assert.equal(typeof state.promise.reject, 'function');
  const caught = state.promise.catch((err) => err);
  state.promise.reject('Request Payload is too big');
  assert.equal(await caught, 'Request Payload is too big');
});
