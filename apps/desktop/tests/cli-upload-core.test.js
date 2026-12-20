'use strict';
// Pure-logic tests for the headless CLI upload core: injected fakes only,
// no disk, network, Telegram or Electron. Synthetic sizes in memory.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// Rastreio de termino (QA2 JournalBusy): se o runner morrer no meio do
// arquivo (assinatura ENOTEMPTY sem stack), o stderr nomeia o ultimo teste
// executado/iniciado. Sem assert/semantica alterados — so observabilidade.
let ultimoTeste = '(nenhum)';
beforeEach((t) => { ultimoTeste = t.name; });
afterEach((t) => {
  ultimoTeste = t.name;
  process.stderr.write(`[cli-upload-core] ultimo teste: ${t.name}\n`);
});
process.on('exit', () => {
  process.stderr.write(`[cli-upload-core] saida do processo; ultimo teste: ${ultimoTeste}\n`);
});
const {
  UploadCore,
  UploadCancelledError,
  UploadFailedError,
  planLogicalParts,
  planTelegramSubParts,
} = require('../src/cli/upload-core');

const MIB = 1024 * 1024;
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function transientError(message) {
  return Object.assign(new Error(message || 'ECONNRESET: connection reset'), { code: 'ECONNRESET' });
}

class FakeReader {
  constructor() {
    this.reads = [];
  }

  async readPart(plan) {
    this.reads.push(plan.partIndex);
    return Buffer.alloc(plan.encSize, plan.partIndex % 251);
  }
}

class FakeSender {
  constructor(options = {}) {
    this.latencyMs = options.latencyMs || 0;
    this.failuresBeforeSuccess = options.failuresBeforeSuccess || new Map();
    this.nextMsgId = options.firstMsgId || 5000;
    this.calls = [];
    this.successes = [];
    this.attemptsByPart = new Map();
    this.active = 0;
    this.maxActive = 0;
    this.onSuccess = options.onSuccess || null;
    this.invalidMsgIdForPart = options.invalidMsgIdForPart ?? -1;
  }

  async sendPart(plan, payload) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const attempts = (this.attemptsByPart.get(plan.partIndex) || 0) + 1;
    this.attemptsByPart.set(plan.partIndex, attempts);
    this.calls.push({ partIndex: plan.partIndex, payloadLength: payload.byteLength });
    try {
      if (this.latencyMs > 0) await realSleep(this.latencyMs);
      const remaining = this.failuresBeforeSuccess.get(plan.partIndex) || 0;
      if (remaining === Infinity) throw transientError('parte ' + plan.partIndex + ' sempre falha');
      if (remaining > 0) {
        this.failuresBeforeSuccess.set(plan.partIndex, remaining - 1);
        throw transientError('falha transiente na parte ' + plan.partIndex);
      }
      const msgId = plan.partIndex === this.invalidMsgIdForPart ? 0 : this.nextMsgId++;
      if (msgId > 0) this.successes.push({ partIndex: plan.partIndex, msgId });
      if (this.onSuccess) this.onSuccess(plan, msgId);
      return { msgId };
    } finally {
      this.active -= 1;
    }
  }
}

class FakeDeleter {
  constructor(options = {}) {
    this.deleted = [];
    this.shouldThrow = Boolean(options.shouldThrow);
  }

  async deleteParts(parts) {
    if (this.shouldThrow) throw new Error('delete falhou');
    for (const part of parts) this.deleted.push(part.msgId);
  }
}

class MemoryCheckpointStore {
  constructor() {
    this.records = new Map();
    this.saves = 0;
    this.bytesWritten = 0;
    this.clears = 0;
  }

  async loadCheckpoint(key) {
    const record = this.records.get(key);
    return record ? JSON.parse(JSON.stringify(record)) : null;
  }

  async saveCheckpoint(key, record) {
    this.saves += 1;
    this.bytesWritten += Buffer.byteLength(JSON.stringify(record), 'utf8');
    this.records.set(key, JSON.parse(JSON.stringify(record)));
  }

  async clearCheckpoint(key) {
    this.clears += 1;
    this.records.delete(key);
  }
}

function makeCore(overrides = {}) {
  const reader = overrides.reader || new FakeReader();
  const sender = overrides.sender || new FakeSender();
  const deleter = 'deleter' in overrides ? overrides.deleter : new FakeDeleter();
  const checkpointStore = overrides.checkpointStore || new MemoryCheckpointStore();
  const delays = [];
  const core = new UploadCore({
    reader,
    sender,
    deleter,
    checkpointStore,
    sleep: async (ms) => { delays.push(ms); },
    random: () => 0,
    now: overrides.now || Date.now,
  });
  return { core, reader, sender, deleter, checkpointStore, delays };
}

function baseRequest(overrides = {}) {
  return {
    checkpointKey: '/pasta/arquivo.bin',
    totalPlainSize: 5 * MIB + 123,
    contentDigest: 'digest-sintetico-1',
    partSizeMib: 1,
    concurrency: 1,
    maxAttempts: 3,
    baseDelayMs: 100,
    ...overrides,
  };
}
test('planLogicalParts dimensiona arquivo sintetico acima de 2 GB sem perder bytes', () => {
  const totalPlainSize = Math.floor(2.1 * 1024 ** 3);
  const plans = planLogicalParts({ totalPlainSize, partSizeMib: 20 });
  assert.equal(plans.length, 108);
  assert.equal(plans.reduce((sum, plan) => sum + plan.plainSize, 0), totalPlainSize);
  assert.equal(plans[0].plainStart, 0);
  assert.equal(plans[plans.length - 1].plainEnd, totalPlainSize);
  for (let index = 0; index < plans.length; index += 1) {
    const plan = plans[index];
    assert.equal(plan.partIndex, index);
    assert.equal(plan.plainEnd - plan.plainStart, plan.plainSize);
    assert.equal(plan.encSize, plan.plainSize);
    if (index > 0) assert.equal(plan.plainStart, plans[index - 1].plainEnd);
  }
});

test('planLogicalParts usa o estimador injetado quando cifrado e falha fechado sem ele', () => {
  const encryptedSizeForPlain = (plainSize) => plainSize + 32;
  const plans = planLogicalParts({
    totalPlainSize: 2 * MIB + 10,
    partSizeMib: 1,
    encrypted: true,
    encryptedSizeForPlain,
  });
  assert.deepEqual(plans.map((plan) => plan.encSize), [MIB + 32, MIB + 32, 42]);
  assert.throws(
    () => planLogicalParts({ totalPlainSize: MIB, partSizeMib: 1, encrypted: true }),
    /encryptedSizeForPlain/,
  );
});

test('planTelegramSubParts nunca ultrapassa 512 KiB e falha acima de 4000 partes', () => {
  const limite = planTelegramSubParts({ sizeBytes: 2000 * MIB, requestedPartSizeKib: 2048 });
  assert.equal(limite.partSizeBytes, 512 * 1024);
  assert.equal(limite.partCount, 4000);
  assert.equal(limite.upgraded, false);

  for (const sizeBytes of [2000 * MIB + 1, Math.floor(2.5 * 1024 ** 3), 4 * 1024 ** 3, 8 * 1024 ** 3]) {
    assert.throws(
      () => planTelegramSubParts({ sizeBytes, requestedPartSizeKib: 512 }),
      /4000/,
      `rejeita tamanho ${sizeBytes} sem inventar partes maiores que 512 KiB`,
    );
  }
});

test('planTelegramSubParts mantem 512 KiB em arquivo pequeno e devolve zero partes para vazio', () => {
  const pequeno = planTelegramSubParts({ sizeBytes: 5 * MIB, requestedPartSizeKib: 2048 });
  assert.equal(pequeno.partSizeBytes, 512 * 1024);
  assert.equal(pequeno.partCount, 10);
  assert.equal(pequeno.upgraded, false);
  assert.deepEqual(planTelegramSubParts({ sizeBytes: 0, requestedPartSizeKib: 512 }), {
    partSizeBytes: 512 * 1024,
    partCount: 0,
    upgraded: false,
  });
});

test('upload envia cada parte logica uma vez, confirma o plano e limpa o checkpoint', async () => {
  const { core, sender, checkpointStore } = makeCore();
  const progress = [];
  const result = await core.uploadFile(baseRequest({
    onProgress: (entry) => progress.push(entry),
  }));
  assert.equal(result.parts.length, 6);
  assert.deepEqual(result.parts.map((part) => part.partIndex), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(
    result.parts.map((part) => part.plainSize),
    [MIB, MIB, MIB, MIB, MIB, 123],
  );
  assert.equal(new Set(result.parts.map((part) => part.msgId)).size, 6);
  assert.deepEqual(sender.successes.map((entry) => entry.partIndex), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(
    sender.calls.map((call) => call.payloadLength),
    [MIB, MIB, MIB, MIB, MIB, 123],
  );
  assert.equal(result.resumedParts, 0);
  assert.equal(result.sentParts, 6);
  assert.equal(result.retries, 0);
  assert.equal(checkpointStore.records.size, 0);
  assert.ok(checkpointStore.clears >= 1);
  assert.equal(progress[progress.length - 1].completedPlainBytes, 5 * MIB + 123);
  for (let index = 1; index < progress.length; index += 1) {
    assert.ok(progress[index].completedPlainBytes >= progress[index - 1].completedPlainBytes);
  }
});

test('upload tenta de novo a mesma parte com backoff ate ela passar', async () => {
  const sender = new FakeSender({ failuresBeforeSuccess: new Map([[2, 2]]) });
  const { core, delays } = makeCore({ sender });
  const result = await core.uploadFile(baseRequest());
  assert.equal(result.parts.length, 6);
  assert.equal(sender.attemptsByPart.get(2), 3);
  assert.equal(result.retries, 2);
  assert.deepEqual(delays, [100, 200]);
});
test('falha definitiva preserva checkpoint e a retomada envia so o que falta', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  const failingSender = new FakeSender({
    failuresBeforeSuccess: new Map([[3, Infinity], [4, Infinity], [5, Infinity]]),
  });
  const first = makeCore({ sender: failingSender, checkpointStore });
  await assert.rejects(
    () => first.core.uploadFile(baseRequest({ maxAttempts: 2 })),
    (err) => {
      assert.ok(err instanceof UploadFailedError);
      assert.equal(err.failedPartIndex, 3);
      assert.deepEqual(err.completedParts.map((part) => part.partIndex), [0, 1, 2]);
      return true;
    },
  );
  assert.equal(failingSender.attemptsByPart.get(3), 2);
  const saved = checkpointStore.records.get('/pasta/arquivo.bin');
  assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0, 1, 2]);

  const healthySender = new FakeSender();
  const secondReader = new FakeReader();
  const second = makeCore({ sender: healthySender, reader: secondReader, checkpointStore });
  const result = await second.core.uploadFile(baseRequest({ maxAttempts: 2 }));
  assert.equal(result.resumedParts, 3);
  assert.equal(result.sentParts, 3);
  assert.deepEqual(secondReader.reads, [3, 4, 5]);
  assert.deepEqual(healthySender.successes.map((entry) => entry.partIndex), [3, 4, 5]);
  assert.deepEqual(result.parts.map((part) => part.msgId).slice(0, 3), [5000, 5001, 5002]);
  assert.equal(checkpointStore.records.size, 0);
});

test('retomada aceita checkpoint esparso de servico paralelo e pula so as partes concluidas', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  checkpointStore.records.set('/pasta/arquivo.bin', {
    version: 1,
    checkpointKey: '/pasta/arquivo.bin',
    totalPlainSize: 5 * MIB + 123,
    partSizeBytes: MIB,
    contentDigest: 'digest-sintetico-1',
    completedParts: [
      { partIndex: 0, msgId: 8000, plainSize: MIB, encSize: MIB },
      { partIndex: 2, msgId: 8002, plainSize: MIB, encSize: MIB },
    ],
  });
  const { core, reader, sender } = makeCore({ checkpointStore });
  const result = await core.uploadFile(baseRequest());
  assert.equal(result.resumedParts, 2);
  assert.deepEqual(reader.reads, [1, 3, 4, 5]);
  assert.deepEqual(sender.successes.map((entry) => entry.partIndex), [1, 3, 4, 5]);
  assert.equal(result.parts[0].msgId, 8000);
  assert.equal(result.parts[2].msgId, 8002);
});

test('checkpoint de arquivo alterado e descartado com rollback das partes velhas', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  checkpointStore.records.set('/pasta/arquivo.bin', {
    version: 1,
    checkpointKey: '/pasta/arquivo.bin',
    totalPlainSize: 5 * MIB + 123,
    partSizeBytes: MIB,
    contentDigest: 'digest-de-outro-conteudo',
    completedParts: [{ partIndex: 0, msgId: 9001, plainSize: MIB, encSize: MIB }],
  });
  const { core, deleter, sender } = makeCore({ checkpointStore });
  const result = await core.uploadFile(baseRequest());
  assert.deepEqual(deleter.deleted, [9001]);
  assert.equal(result.resumedParts, 0);
  assert.equal(result.parts.length, 6);
  assert.equal(sender.successes.length, 6);
});

test('cancelamento pelo usuario apaga as partes ja enviadas e invalida o checkpoint', async () => {
  const controller = new AbortController();
  const sender = new FakeSender({
    onSuccess: (plan) => { if (plan.partIndex === 1) controller.abort(); },
  });
  const { core, deleter, checkpointStore } = makeCore({ sender });
  await assert.rejects(
    () => core.uploadFile(baseRequest({ signal: controller.signal })),
    (err) => {
      assert.ok(err instanceof UploadCancelledError);
      assert.equal(err.code, 'ECONNABORTED');
      assert.deepEqual(err.completedParts.map((part) => part.partIndex), [0, 1]);
      return true;
    },
  );
  assert.equal(sender.calls.length, 2);
  assert.deepEqual(deleter.deleted, [5000, 5001]);
  assert.equal(checkpointStore.records.size, 0);
});

test('cancelamento sem porta de rollback preserva o checkpoint para o chamador decidir', async () => {
  const controller = new AbortController();
  const sender = new FakeSender({
    onSuccess: (plan) => { if (plan.partIndex === 1) controller.abort(); },
  });
  const { core, checkpointStore } = makeCore({ sender, deleter: undefined });
  await assert.rejects(
    () => core.uploadFile(baseRequest({ signal: controller.signal })),
    (err) => err instanceof UploadCancelledError,
  );
  const saved = checkpointStore.records.get('/pasta/arquivo.bin');
  assert.equal(saved.completedParts.length, 2);
});
test('concorrencia limitada envia em paralelo sem passar do teto de workers', async () => {
  const sender = new FakeSender({ latencyMs: 5 });
  const { core } = makeCore({ sender });
  const result = await core.uploadFile(baseRequest({
    totalPlainSize: 40 * MIB,
    concurrency: 4,
    maxAttempts: 1,
  }));
  assert.equal(result.parts.length, 40);
  assert.equal(sender.successes.length, 40);
  assert.equal(new Set(sender.successes.map((entry) => entry.partIndex)).size, 40);
  assert.ok(sender.maxActive <= 4);
  assert.ok(sender.maxActive > 1);
});

test('msgId invalido do remetente falha a parte sem consumir retries', async () => {
  const sender = new FakeSender({ invalidMsgIdForPart: 1 });
  const { core, checkpointStore } = makeCore({ sender });
  await assert.rejects(
    () => core.uploadFile(baseRequest()),
    (err) => {
      assert.ok(err instanceof UploadFailedError);
      assert.equal(err.failedPartIndex, 1);
      return true;
    },
  );
  assert.equal(sender.attemptsByPart.get(1), 1);
  const saved = checkpointStore.records.get('/pasta/arquivo.bin');
  assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0]);
});

test('payload com tamanho errado falha antes de chamar o remetente', async () => {
  class WrongLengthReader {
    async readPart(plan) {
      if (plan.partIndex === 1) return Buffer.alloc(1);
      return Buffer.alloc(plan.encSize, 7);
    }
  }
  const sender = new FakeSender();
  const { core } = makeCore({ sender, reader: new WrongLengthReader() });
  await assert.rejects(
    () => core.uploadFile(baseRequest()),
    (err) => err instanceof UploadFailedError && err.failedPartIndex === 1,
  );
  assert.ok(!sender.calls.some((call) => call.partIndex === 1));
});

test('falha ao persistir checkpoint interrompe o envio com as concluidas no erro', async () => {
  class FailingSecondSaveStore extends MemoryCheckpointStore {
    async saveCheckpoint(key, record) {
      this.saves += 1;
      if (this.saves === 2) throw new Error('disco cheio ao salvar checkpoint');
      this.records.set(key, JSON.parse(JSON.stringify(record)));
    }
  }
  const checkpointStore = new FailingSecondSaveStore();
  const { core } = makeCore({ checkpointStore });
  await assert.rejects(
    () => core.uploadFile(baseRequest()),
    (err) => {
      assert.ok(err instanceof UploadFailedError);
      assert.equal(err.completedParts.length, 2);
      assert.match(String(err.cause && err.cause.message), /disco cheio/);
      return true;
    },
  );
});

test('arquivo vazio termina sem chamar o remetente', async () => {
  const sender = new FakeSender();
  const { core } = makeCore({ sender });
  const result = await core.uploadFile(baseRequest({ totalPlainSize: 0 }));
  assert.deepEqual(result.parts, []);
  assert.equal(result.sentParts, 0);
  assert.equal(sender.calls.length, 0);
});
const { UPLOAD_PART_SIZE, LARGE_FILE_THRESHOLD } = require('../src/telegram/protocol');

test('paridade com protocol.ts: teto de mensagem pequena e limiar de arquivo grande', () => {
  const atThreshold = planTelegramSubParts({
    sizeBytes: LARGE_FILE_THRESHOLD,
    requestedPartSizeKib: 2048,
  });
  assert.equal(atThreshold.partSizeBytes, UPLOAD_PART_SIZE);

  const aboveThreshold = planTelegramSubParts({
    sizeBytes: LARGE_FILE_THRESHOLD + 1,
    requestedPartSizeKib: 2048,
  });
  assert.equal(aboveThreshold.partSizeBytes, 512 * 1024);
  assert.equal(aboveThreshold.upgraded, false);
});
const nodeCrypto = require('node:crypto');
const STREAM_CHUNK_BYTES = 64 * 1024;

function patternByteAt(partIndex, offset) {
  return (offset + partIndex * 7) % 256;
}

function patternChunk(partIndex, startOffset, length) {
  const chunk = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    chunk[index] = patternByteAt(partIndex, startOffset + index);
  }
  return chunk;
}

class PatternByteReader {
  async readPart(plan) {
    return patternChunk(plan.partIndex, 0, plan.encSize);
  }
}

class HashByteSender {
  constructor() {
    this.nextMsgId = 5000;
    this.hashesByPart = new Map();
  }

  async sendPart(plan, payload) {
    const hash = nodeCrypto.createHash('sha256');
    hash.update(payload);
    this.hashesByPart.set(plan.partIndex, hash.digest('hex'));
    const msgId = this.nextMsgId;
    this.nextMsgId += 1;
    return { msgId };
  }
}

class FakeStreamingPayload {
  constructor(plan, tracker, declaredByteLength) {
    this.plan = plan;
    this.tracker = tracker;
    this.totalBytes = plan.encSize;
    this.byteLength = declaredByteLength;
    this.bytesRead = 0;
    this.closed = false;
  }

  async *openStream() {
    let offset = 0;
    while (offset < this.totalBytes) {
      const length = Math.min(STREAM_CHUNK_BYTES, this.totalBytes - offset);
      const chunk = patternChunk(this.plan.partIndex, offset, length);
      this.tracker.liveBuffers += 1;
      this.tracker.liveBytes += length;
      this.tracker.maxLiveBuffers = Math.max(this.tracker.maxLiveBuffers, this.tracker.liveBuffers);
      this.tracker.maxLiveBytes = Math.max(this.tracker.maxLiveBytes, this.tracker.liveBytes);
      this.tracker.maxChunkBytes = Math.max(this.tracker.maxChunkBytes, length);
      this.tracker.chunksProduced += 1;
      this.bytesRead += length;
      try {
        yield chunk;
      } finally {
        this.tracker.liveBuffers -= 1;
        this.tracker.liveBytes -= length;
      }
      offset += length;
    }
  }

  async close() {
    this.closed = true;
  }
}

class FakeStreamingReader {
  constructor(options = {}) {
    this.declaredLengthDeltaByPart = options.declaredLengthDeltaByPart || new Map();
    this.opensByPart = new Map();
    this.payloads = [];
    this.tracker = {
      liveBuffers: 0,
      maxLiveBuffers: 0,
      liveBytes: 0,
      maxLiveBytes: 0,
      maxChunkBytes: 0,
      chunksProduced: 0,
    };
  }

  async openPart(plan) {
    const opens = (this.opensByPart.get(plan.partIndex) || 0) + 1;
    this.opensByPart.set(plan.partIndex, opens);
    const delta = this.declaredLengthDeltaByPart.get(plan.partIndex) || 0;
    const payload = new FakeStreamingPayload(plan, this.tracker, plan.encSize + delta);
    this.payloads.push(payload);
    return payload;
  }
}

class FakeStreamingSender {
  constructor(options = {}) {
    this.latencyMs = options.latencyMs || 0;
    this.chunkDelayMs = options.chunkDelayMs || 0;
    this.failuresBeforeSuccess = options.failuresBeforeSuccess || new Map();
    this.failOnLastChunkByPart = options.failOnLastChunkByPart || new Map();
    this.onSuccess = options.onSuccess || null;
    this.nextMsgId = 6000;
    this.calls = [];
    this.successes = [];
    this.hashesByPart = new Map();
    this.attemptsByPart = new Map();
    this.active = 0;
    this.maxActive = 0;
  }

  async sendPartStream(plan, payload) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    const attempts = (this.attemptsByPart.get(plan.partIndex) || 0) + 1;
    this.attemptsByPart.set(plan.partIndex, attempts);
    this.calls.push(plan.partIndex);
    try {
      if (this.latencyMs > 0) await realSleep(this.latencyMs);
      const hash = nodeCrypto.createHash('sha256');
      let receivedBytes = 0;
      for await (const chunk of payload.openStream()) {
        hash.update(chunk);
        receivedBytes += chunk.byteLength;
        if (this.chunkDelayMs > 0) await realSleep(this.chunkDelayMs);
        const failOnLastChunk = this.failOnLastChunkByPart.get(plan.partIndex) || 0;
        if (failOnLastChunk > 0 && receivedBytes >= plan.encSize) {
          this.failOnLastChunkByPart.set(plan.partIndex, failOnLastChunk - 1);
          throw transientError('falha no ultimo chunk da parte ' + plan.partIndex);
        }
      }
      const remaining = this.failuresBeforeSuccess.get(plan.partIndex) || 0;
      if (remaining > 0) {
        this.failuresBeforeSuccess.set(plan.partIndex, remaining - 1);
        throw transientError('falha transiente na parte ' + plan.partIndex);
      }
      const msgId = this.nextMsgId;
      this.nextMsgId += 1;
      this.hashesByPart.set(plan.partIndex, hash.digest('hex'));
      this.successes.push({ partIndex: plan.partIndex, msgId });
      if (this.onSuccess) this.onSuccess(plan, msgId);
      return { msgId };
    } finally {
      this.active -= 1;
    }
  }
}

function makeStreamingCore(overrides = {}) {
  const streamReader = overrides.streamReader
    || new FakeStreamingReader(overrides.readerOptions || {});
  const streamSender = overrides.streamSender || new FakeStreamingSender({
    latencyMs: overrides.latencyMs || 0,
    chunkDelayMs: overrides.chunkDelayMs || 0,
    failuresBeforeSuccess: overrides.failuresBeforeSuccess || new Map(),
    onSuccess: overrides.onSuccess || null,
  });
  const deleter = 'deleter' in overrides ? overrides.deleter : new FakeDeleter();
  const checkpointStore = overrides.checkpointStore || new MemoryCheckpointStore();
  const delays = [];
  const core = new UploadCore({
    streamReader,
    streamSender,
    deleter,
    checkpointStore,
    encryptedSizeForPlain: overrides.encryptedSizeForPlain,
    sleep: async (ms) => { delays.push(ms); },
    random: () => 0,
  });
  return { core, streamReader, streamSender, deleter, checkpointStore, delays };
}
test('streaming cifrado: hash por parte identico ao caminho em memoria com buffers vivos limitados', async () => {
  const encryptedSizeForPlain = (plainSize) => plainSize + 32;
  const request = baseRequest({ encrypted: true });
  const byteSender = new HashByteSender();
  const byteCore = new UploadCore({
    reader: new PatternByteReader(),
    sender: byteSender,
    checkpointStore: new MemoryCheckpointStore(),
    encryptedSizeForPlain,
    sleep: async () => {},
    random: () => 0,
  });
  const byteResult = await byteCore.uploadFile(request);
  assert.equal(byteResult.parts.length, 6);

  const streaming = makeStreamingCore({ encryptedSizeForPlain, latencyMs: 2, chunkDelayMs: 2 });
  const streamResult = await streaming.core.uploadFile({ ...request, concurrency: 3 });
  assert.equal(streamResult.parts.length, 6);
  assert.deepEqual(streaming.streamSender.hashesByPart, byteSender.hashesByPart);
  assert.deepEqual(
    streamResult.parts.map((part) => [part.partIndex, part.plainSize, part.encSize]),
    byteResult.parts.map((part) => [part.partIndex, part.plainSize, part.encSize]),
  );

  const tracker = streaming.streamReader.tracker;
  assert.ok(tracker.maxLiveBuffers <= 3, 'buffers vivos acima do teto de workers: ' + tracker.maxLiveBuffers);
  assert.ok(tracker.maxLiveBuffers >= 2, 'sem sobreposicao entre workers: ' + tracker.maxLiveBuffers);
  assert.ok(tracker.maxLiveBytes <= 3 * STREAM_CHUNK_BYTES);
  assert.equal(tracker.maxChunkBytes, STREAM_CHUNK_BYTES);
  assert.ok(tracker.maxChunkBytes < MIB);
  assert.equal(tracker.liveBuffers, 0);
  assert.equal(tracker.liveBytes, 0);
  const expectedChunks = byteResult.parts.reduce(
    (sum, part) => sum + Math.ceil(part.encSize / STREAM_CHUNK_BYTES),
    0,
  );
  assert.equal(tracker.chunksProduced, expectedChunks);
  assert.equal(streaming.checkpointStore.records.size, 0);
});

test('streaming: falha no envio reabre a stream da mesma parte', async () => {
  const streaming = makeStreamingCore({
    failuresBeforeSuccess: new Map([[2, 1]]),
    encryptedSizeForPlain: (plainSize) => plainSize + 32,
  });
  const result = await streaming.core.uploadFile(baseRequest({ encrypted: true, maxAttempts: 3 }));
  assert.equal(result.parts.length, 6);
  assert.equal(result.retries, 1);
  assert.equal(streaming.streamReader.opensByPart.get(2), 2);
  assert.equal(streaming.streamReader.opensByPart.get(0), 1);
});

test('streaming: byteLength declarado errado falha antes do remetente', async () => {
  const streamReader = new FakeStreamingReader({
    declaredLengthDeltaByPart: new Map([[1, 1]]),
  });
  const { core, streamSender, checkpointStore } = makeStreamingCore({ streamReader });
  await assert.rejects(
    () => core.uploadFile(baseRequest()),
    (err) => err instanceof UploadFailedError && err.failedPartIndex === 1,
  );
  assert.ok(!streamSender.attemptsByPart.has(1));
  const saved = checkpointStore.records.get('/pasta/arquivo.bin');
  assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0]);
});

test('streaming: cancelamento apaga partes enviadas e invalida checkpoint', async () => {
  const controller = new AbortController();
  const { core, deleter, checkpointStore, streamSender } = makeStreamingCore({
    onSuccess: (plan) => { if (plan.partIndex === 1) controller.abort(); },
  });
  await assert.rejects(
    () => core.uploadFile(baseRequest({ signal: controller.signal })),
    (err) => {
      assert.ok(err instanceof UploadCancelledError);
      assert.equal(err.code, 'ECONNABORTED');
      return true;
    },
  );
  assert.deepEqual(deleter.deleted, [6000, 6001]);
  assert.equal(streamSender.successes.length, 2);
  assert.equal(checkpointStore.records.size, 0);
});
test('limite exato: 1MiB vira uma parte cheia e 1MiB mais 1 vira duas partes', async () => {
  assert.deepEqual(
    planLogicalParts({ totalPlainSize: MIB, partSizeMib: 1 }).map((plan) => [plan.plainSize, plan.encSize]),
    [[MIB, MIB]],
  );
  assert.deepEqual(
    planLogicalParts({ totalPlainSize: MIB + 1, partSizeMib: 1 }).map((plan) => plan.plainSize),
    [MIB, 1],
  );
  const { core, sender } = makeCore();
  const exact = await core.uploadFile(baseRequest({ totalPlainSize: MIB }));
  assert.equal(exact.parts.length, 1);
  assert.equal(sender.successes.length, 1);
  const plus = await core.uploadFile(baseRequest({
    totalPlainSize: MIB + 1,
    checkpointKey: '/pasta/outro.bin',
    contentDigest: 'digest-sintetico-2',
  }));
  assert.equal(plus.parts.length, 2);
  assert.equal(sender.successes.length, 3);
});

test('cancelamento durante o backoff interrompe a espera e faz rollback', async () => {
  const controller = new AbortController();
  const sender = new FakeSender({
    failuresBeforeSuccess: new Map([[1, 1]]),
    onSuccess: (plan) => {
      if (plan.partIndex === 0) setTimeout(() => controller.abort(), 100);
    },
  });
  const checkpointStore = new MemoryCheckpointStore();
  const deleter = new FakeDeleter();
  const core = new UploadCore({
    reader: new FakeReader(),
    sender,
    deleter,
    checkpointStore,
    random: () => 0,
  });
  const startedAt = Date.now();
  await assert.rejects(
    () => core.uploadFile(baseRequest({
      signal: controller.signal,
      baseDelayMs: 5000,
      maxAttempts: 4,
    })),
    (err) => {
      assert.ok(err instanceof UploadCancelledError);
      assert.deepEqual(err.completedParts.map((part) => part.partIndex), [0]);
      return true;
    },
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 2000, 'backoff nao foi interrompido pelo cancelamento: ' + elapsedMs + 'ms');
  assert.equal(sender.attemptsByPart.get(1), 1);
  assert.deepEqual(deleter.deleted, [5000]);
  assert.equal(checkpointStore.records.size, 0);
});

test('cancelamento durante a leitura impede o envio da parte que ainda nao foi lida', async () => {
  const controller = new AbortController();
  let releaseSecondRead;
  let secondReadStarted;
  const secondReadGate = new Promise((resolve) => { releaseSecondRead = resolve; });
  const secondReadStartedGate = new Promise((resolve) => { secondReadStarted = resolve; });
  const reader = {
    reads: [],
    async readPart(plan) {
      this.reads.push(plan.partIndex);
      if (plan.partIndex === 1) {
        secondReadStarted();
        await secondReadGate;
      }
      return Buffer.alloc(plan.encSize, plan.partIndex);
    },
  };
  const sender = new FakeSender();
  const checkpointStore = new MemoryCheckpointStore();
  const deleter = new FakeDeleter();
  const { core } = makeCore({ reader, sender, checkpointStore, deleter });

  const upload = core.uploadFile(baseRequest({ signal: controller.signal }));
  await secondReadStartedGate;
  controller.abort();
  releaseSecondRead();

  await assert.rejects(
    () => upload,
    (error) => error instanceof UploadCancelledError && error.code === 'ECONNABORTED',
  );
  assert.deepEqual(reader.reads, [0, 1]);
  assert.deepEqual(sender.successes.map((part) => part.partIndex), [0]);
  assert.deepEqual(deleter.deleted, [5000]);
  assert.equal(checkpointStore.records.size, 0);
});

test('cancelamento durante verifyPart preserva msgId remoto para rollback', async () => {
  const controller = new AbortController();
  let releaseVerification;
  let verificationStarted;
  const verificationGate = new Promise((resolve) => { releaseVerification = resolve; });
  const verificationStartedGate = new Promise((resolve) => { verificationStarted = resolve; });
  const sender = {
    async sendPart() {
      return { msgId: 7100 };
    },
    async verifyPart() {
      verificationStarted();
      await verificationGate;
      throw Object.assign(new Error('verificacao interrompida'), { name: 'AbortError' });
    },
  };
  const { core, deleter, checkpointStore } = makeCore({ sender });

  const upload = core.uploadFile(baseRequest({ signal: controller.signal }));
  await verificationStartedGate;
  controller.abort();
  releaseVerification();

  await assert.rejects(
    () => upload,
    (error) => error instanceof UploadCancelledError && error.code === 'ECONNABORTED',
  );
  assert.deepEqual(deleter.deleted, [7100]);
  assert.equal(checkpointStore.records.size, 0);
});

test('checkpoint com tamanho divergente nao e aceito como retomada', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  checkpointStore.records.set('/pasta/arquivo.bin', {
    version: 1,
    checkpointKey: '/pasta/arquivo.bin',
    totalPlainSize: 9 * MIB,
    partSizeBytes: MIB,
    contentDigest: 'digest-sintetico-1',
    completedParts: [{ partIndex: 0, msgId: 9001, plainSize: MIB, encSize: MIB }],
  });
  const { core, deleter, sender } = makeCore({ checkpointStore });
  const result = await core.uploadFile(baseRequest());
  assert.deepEqual(deleter.deleted, [9001]);
  assert.equal(result.resumedParts, 0);
  assert.equal(result.parts.length, 6);
  assert.equal(sender.successes.length, 6);
});

test('checkpoint com identidade divergente nao e aceito como retomada', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  checkpointStore.records.set('/pasta/arquivo.bin', {
    version: 1,
    checkpointKey: '/outra-identidade.bin',
    totalPlainSize: 5 * MIB + 123,
    partSizeBytes: MIB,
    contentDigest: 'digest-sintetico-1',
    completedParts: [{ partIndex: 0, msgId: 9002, plainSize: MIB, encSize: MIB }],
  });
  const { core, deleter, sender } = makeCore({ checkpointStore });
  const result = await core.uploadFile(baseRequest());
  assert.deepEqual(deleter.deleted, [9002]);
  assert.equal(result.resumedParts, 0);
  assert.equal(result.parts.length, 6);
  assert.equal(sender.successes.length, 6);
});

test('arquivo vazio descarta checkpoint obsoleto com partes enviadas', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  checkpointStore.records.set('/pasta/arquivo.bin', {
    version: 1,
    checkpointKey: '/pasta/arquivo.bin',
    totalPlainSize: 5 * MIB + 123,
    partSizeBytes: MIB,
    contentDigest: 'digest-sintetico-1',
    completedParts: [{ partIndex: 0, msgId: 9100, plainSize: MIB, encSize: MIB }],
  });
  const sender = new FakeSender();
  const { core, deleter } = makeCore({ sender, checkpointStore });
  const result = await core.uploadFile(baseRequest({ totalPlainSize: 0 }));
  assert.deepEqual(result.parts, []);
  assert.deepEqual(deleter.deleted, [9100]);
  assert.equal(sender.calls.length, 0);
  assert.equal(checkpointStore.records.size, 0);
});
test('streaming: falha no ultimo chunk fecha o handle e o retry reabre do zero', async () => {
  const streamReader = new FakeStreamingReader();
  const streamSender = new FakeStreamingSender({
    failOnLastChunkByPart: new Map([[1, 1]]),
  });
  const { core } = makeStreamingCore({ streamReader, streamSender });
  const result = await core.uploadFile(baseRequest({ concurrency: 1, maxAttempts: 3 }));
  assert.equal(result.parts.length, 6);
  assert.equal(result.retries, 1);
  assert.equal(streamReader.opensByPart.get(1), 2);
  const firstAttemptPayload = streamReader.payloads.find((payload) => payload.plan.partIndex === 1);
  assert.equal(firstAttemptPayload.closed, true);
  assert.equal(streamReader.tracker.liveBuffers, 0);
  assert.equal(streamReader.tracker.liveBytes, 0);
  const expectedHash = nodeCrypto.createHash('sha256');
  expectedHash.update(patternChunk(1, 0, MIB));
  assert.equal(streamSender.hashesByPart.get(1), expectedHash.digest('hex'));
});

test('concorrencia 16 com falhas intermitentes mantem contagens exatas', async () => {
  const failures = new Map();
  for (let index = 0; index < 64; index += 1) {
    if (index % 5 === 0) failures.set(index, 1);
  }
  failures.set(7, 2);
  const sender = new FakeSender({ latencyMs: 2, failuresBeforeSuccess: failures });
  const { core } = makeCore({ sender });
  const result = await core.uploadFile(baseRequest({
    totalPlainSize: 64 * MIB,
    concurrency: 16,
    maxAttempts: 4,
    baseDelayMs: 10,
  }));
  assert.equal(result.parts.length, 64);
  assert.equal(result.retries, 15);
  assert.equal(sender.calls.length, 79);
  assert.equal(sender.successes.length, 64);
  assert.equal(new Set(sender.successes.map((entry) => entry.partIndex)).size, 64);
  assert.ok(sender.maxActive <= 16);
  assert.equal(sender.attemptsByPart.get(7), 3);
  assert.equal(sender.attemptsByPart.get(0), 2);
});
function reconstructDeltaRecord(entry) {
  if (!entry || (!entry.base && entry.deltas.length === 0)) return null;
  const identity = entry.base || entry.deltas[0];
  const partsByIndex = new Map();
  if (entry.base) {
    for (const part of entry.base.completedParts) partsByIndex.set(part.partIndex, part);
  }
  for (const delta of entry.deltas) {
    for (const part of delta.newParts) partsByIndex.set(part.partIndex, part);
  }
  const completedParts = [...partsByIndex.values()].sort((a, b) => a.partIndex - b.partIndex);
  return {
    version: 1,
    checkpointKey: identity.checkpointKey,
    totalPlainSize: identity.totalPlainSize,
    partSizeBytes: identity.partSizeBytes,
    contentDigest: identity.contentDigest,
    completedParts,
  };
}

class MemoryDeltaCheckpointStore {
  constructor(options = {}) {
    this.compactionThreshold = options.compactionThreshold || 64;
    this.entries = new Map();
    this.bytesWritten = 0;
    this.appends = 0;
    this.compactions = 0;
  }

  async loadCheckpoint(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    const record = reconstructDeltaRecord(entry);
    return record ? JSON.parse(JSON.stringify(record)) : null;
  }

  async appendCheckpointDelta(key, delta) {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { base: null, deltas: [] };
      this.entries.set(key, entry);
    }
    entry.deltas.push(JSON.parse(JSON.stringify(delta)));
    this.appends += 1;
    this.bytesWritten += Buffer.byteLength(JSON.stringify(delta), 'utf8');
    if (entry.deltas.length >= this.compactionThreshold) {
      entry.base = reconstructDeltaRecord(entry);
      entry.deltas = [];
      this.compactions += 1;
      this.bytesWritten += Buffer.byteLength(JSON.stringify(entry.base), 'utf8');
    }
  }

  async clearCheckpoint(key) {
    this.entries.delete(key);
  }
}

function makeDeltaCore(overrides = {}) {
  const reader = overrides.reader || new FakeReader();
  const sender = overrides.sender || new FakeSender();
  const deleter = 'deleter' in overrides ? overrides.deleter : new FakeDeleter();
  const checkpointDeltaStore = overrides.checkpointDeltaStore || new MemoryDeltaCheckpointStore();
  const delays = [];
  const deps = {
    reader,
    sender,
    deleter,
    checkpointDeltaStore,
    sleep: async (ms) => { delays.push(ms); },
    random: () => 0,
  };
  if (overrides.checkpointStore) deps.checkpointStore = overrides.checkpointStore;
  const core = new UploadCore(deps);
  return { core, reader, sender, deleter, checkpointDeltaStore, delays };
}

async function runCheckpointWorkload(store, totalParts, failFromPart) {
  const failures = new Map();
  for (let index = failFromPart; index < totalParts; index += 1) {
    failures.set(index, Infinity);
  }
  const sender = new FakeSender({ failuresBeforeSuccess: failures });
  const deps = {
    reader: new FakeReader(),
    sender,
    sleep: async () => {},
    random: () => 0,
  };
  if (store instanceof MemoryDeltaCheckpointStore) {
    deps.checkpointDeltaStore = store;
  } else {
    deps.checkpointStore = store;
  }
  const core = new UploadCore(deps);
  await assert.rejects(
    () => core.uploadFile({
      checkpointKey: '/soak.bin',
      totalPlainSize: totalParts * MIB,
      contentDigest: 'digest-soak',
      partSizeMib: 1,
      concurrency: 4,
      maxAttempts: 1,
    }),
    (err) => err instanceof UploadFailedError,
  );
  return sender;
}

function normalizedRecord(record) {
  return {
    version: record.version,
    checkpointKey: record.checkpointKey,
    totalPlainSize: record.totalPlainSize,
    partSizeBytes: record.partSizeBytes,
    contentDigest: record.contentDigest,
    completedParts: record.completedParts.map((part) => [part.partIndex, part.plainSize, part.encSize]),
  };
}
test('checkpoint delta: bytes escritos crescem linearmente e reconstrucao equivale ao snapshot', async () => {
  const full64 = new MemoryCheckpointStore();
  await runCheckpointWorkload(full64, 64, 60);
  const full256 = new MemoryCheckpointStore();
  const fullSender = await runCheckpointWorkload(full256, 256, 250);
  const delta64 = new MemoryDeltaCheckpointStore();
  await runCheckpointWorkload(delta64, 64, 60);
  const delta256 = new MemoryDeltaCheckpointStore();
  const deltaSender = await runCheckpointWorkload(delta256, 256, 250);

  const fullRecord = full256.records.get('/soak.bin');
  const deltaRecord = await delta256.loadCheckpoint('/soak.bin');
  assert.deepEqual(normalizedRecord(deltaRecord), normalizedRecord(fullRecord));
  assert.equal(deltaRecord.completedParts.length, 250);
  assert.deepEqual(
    deltaRecord.completedParts.map((part) => part.msgId).sort((a, b) => a - b),
    deltaSender.successes.map((entry) => entry.msgId).sort((a, b) => a - b),
  );
  assert.equal(fullSender.successes.length, 250);

  const fullRatio = full256.bytesWritten / full64.bytesWritten;
  const deltaRatio = delta256.bytesWritten / delta64.bytesWritten;
  assert.ok(fullRatio > 10, 'snapshot deveria crescer quadraticamente, razia=' + fullRatio);
  assert.ok(deltaRatio <= 7, 'delta deveria crescer ~linearmente, razao=' + deltaRatio);
  assert.ok(deltaRatio < fullRatio / 2, 'delta=' + deltaRatio + ' full=' + fullRatio);
  assert.ok(
    delta256.bytesWritten * 8 < full256.bytesWritten,
    'delta256=' + delta256.bytesWritten + ' full256=' + full256.bytesWritten,
  );
  assert.ok(delta256.bytesWritten < 512 * 1024, 'delta256=' + delta256.bytesWritten);
});

test('checkpoint delta: retomada reconstrói as partes faltantes a partir dos deltas', async () => {
  const checkpointDeltaStore = new MemoryDeltaCheckpointStore();
  const firstSender = await runCheckpointWorkload(checkpointDeltaStore, 256, 250);
  const msgIdByPart = new Map(firstSender.successes.map((entry) => [entry.partIndex, entry.msgId]));
  assert.equal(msgIdByPart.size, 250);

  const secondSender = new FakeSender();
  const secondReader = new FakeReader();
  const { core } = makeDeltaCore({
    reader: secondReader,
    sender: secondSender,
    checkpointDeltaStore,
  });
  const result = await core.uploadFile({
    checkpointKey: '/soak.bin',
    totalPlainSize: 256 * MIB,
    contentDigest: 'digest-soak',
    partSizeMib: 1,
    concurrency: 4,
    maxAttempts: 2,
  });
  assert.equal(result.resumedParts, 250);
  assert.equal(result.sentParts, 6);
  assert.deepEqual(secondReader.reads.slice().sort((a, b) => a - b), [250, 251, 252, 253, 254, 255]);
  for (let index = 0; index < 250; index += 1) {
    assert.equal(result.parts[index].msgId, msgIdByPart.get(index));
  }
  assert.equal(checkpointDeltaStore.entries.size, 0);
});

test('checkpoint delta tem precedencia sobre o store completo quando ambos sao injetados', async () => {
  const checkpointStore = new MemoryCheckpointStore();
  const { core, checkpointDeltaStore } = makeDeltaCore({ checkpointStore });
  const result = await core.uploadFile(baseRequest());
  assert.equal(result.parts.length, 6);
  assert.equal(checkpointStore.saves, 0);
  assert.equal(checkpointDeltaStore.appends, 6);
  assert.equal(checkpointDeltaStore.entries.size, 0);
});
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

class TempStreamingPayload {
  constructor(filePath, byteLength, tracker) {
    this.filePath = filePath;
    this.byteLength = byteLength;
    this.tracker = tracker;
    this.bytesRead = 0;
    this.closed = false;
  }

  async *openStream() {
    const stream = fs.createReadStream(this.filePath, { highWaterMark: STREAM_CHUNK_BYTES });
    for await (const chunk of stream) {
      this.tracker.liveBuffers += 1;
      this.tracker.liveBytes += chunk.length;
      this.tracker.maxLiveBuffers = Math.max(this.tracker.maxLiveBuffers, this.tracker.liveBuffers);
      this.tracker.maxLiveBytes = Math.max(this.tracker.maxLiveBytes, this.tracker.liveBytes);
      this.tracker.maxChunkBytes = Math.max(this.tracker.maxChunkBytes, chunk.length);
      this.tracker.chunksProduced += 1;
      this.bytesRead += chunk.length;
      try {
        yield chunk;
      } finally {
        this.tracker.liveBuffers -= 1;
        this.tracker.liveBytes -= chunk.length;
      }
    }
  }

  async close() {
    this.closed = true;
    await fs.promises.rm(this.filePath, { force: true });
  }
}

class TempStreamingReader {
  constructor(workdir, options = {}) {
    this.workdir = workdir;
    this.declaredLengthDeltaByPart = options.declaredLengthDeltaByPart || new Map();
    this.payloads = [];
    this.counter = 0;
    this.tracker = {
      liveBuffers: 0,
      maxLiveBuffers: 0,
      liveBytes: 0,
      maxLiveBytes: 0,
      maxChunkBytes: 0,
      chunksProduced: 0,
    };
  }

  async openPart(plan) {
    const unique = nodeCrypto.randomBytes(3).toString('hex');
    const filePath = path.join(
      this.workdir,
      'part-' + plan.partIndex + '-' + process.pid + '-' + this.counter + '-' + unique + '.tmp',
    );
    this.counter += 1;
    await fs.promises.writeFile(filePath, patternChunk(plan.partIndex, 0, plan.encSize));
    const delta = this.declaredLengthDeltaByPart.get(plan.partIndex) || 0;
    const payload = new TempStreamingPayload(filePath, plan.encSize + delta, this.tracker);
    this.payloads.push(payload);
    return payload;
  }
}

class TempStreamingSender {
  constructor(options = {}) {
    this.mode = options.mode || 'ok';
    this.failPartIndex = options.failPartIndex ?? -1;
    this.failOnLastChunkByPart = options.failOnLastChunkByPart || new Map();
    this.signal = options.signal || null;
    this.chunkDelayMs = options.chunkDelayMs || 0;
    this.onSuccess = options.onSuccess || null;
    this.onChunk = options.onChunk || null;
    this.nextMsgId = 6000;
    this.calls = [];
    this.successes = [];
    this.hashesByPart = new Map();
    this.attemptsByPart = new Map();
  }

  async sendPartStream(plan, payload) {
    const attempts = (this.attemptsByPart.get(plan.partIndex) || 0) + 1;
    this.attemptsByPart.set(plan.partIndex, attempts);
    this.calls.push(plan.partIndex);
    const hash = nodeCrypto.createHash('sha256');
    let receivedBytes = 0;
    for await (const chunk of payload.openStream()) {
      hash.update(chunk);
      receivedBytes += chunk.byteLength;
      if (this.onChunk) this.onChunk(plan, receivedBytes);
      if (this.chunkDelayMs > 0) await realSleep(this.chunkDelayMs);
      if (this.signal && this.signal.aborted) {
        throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      }
      if (this.mode === 'cut' && plan.partIndex === this.failPartIndex && receivedBytes * 2 >= plan.encSize) {
        throw transientError('conexao cortada no meio da parte ' + plan.partIndex);
      }
      if (this.mode === 'short' && plan.partIndex === this.failPartIndex && receivedBytes * 2 >= plan.encSize) {
        break;
      }
      const failOnLastChunk = this.failOnLastChunkByPart.get(plan.partIndex) || 0;
      if (failOnLastChunk > 0 && receivedBytes >= plan.encSize) {
        this.failOnLastChunkByPart.set(plan.partIndex, failOnLastChunk - 1);
        throw transientError('falha no ultimo chunk da parte ' + plan.partIndex);
      }
    }
    const msgId = this.nextMsgId;
    this.nextMsgId += 1;
    this.hashesByPart.set(plan.partIndex, hash.digest('hex'));
    this.successes.push({ partIndex: plan.partIndex, msgId });
    if (this.onSuccess) this.onSuccess(plan, msgId);
    return { msgId };
  }
}

function makeTempStreamingCore(workdir, overrides = {}) {
  const reader = overrides.reader || new TempStreamingReader(workdir, overrides.readerOptions || {});
  const sender = overrides.sender || new TempStreamingSender(overrides.senderOptions || {});
  const deleter = 'deleter' in overrides ? overrides.deleter : new FakeDeleter();
  const checkpointStore = overrides.checkpointStore || new MemoryCheckpointStore();
  const core = new UploadCore({
    streamReader: reader,
    streamSender: sender,
    deleter,
    checkpointStore,
    sleep: async () => {},
    random: () => 0,
  });
  return { core, reader, sender, deleter, checkpointStore };
}

async function withWorkdir(fn) {
  const workdir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tv-cli-core-'));
  try {
    return await fn(workdir);
  } finally {
    // Termination hardening (QA5): a killed child's last async writes can
    // still be settling (lazy flush) when cleanup runs under suite load;
    // a single rm races the settle and the file-level failure hides the
    // real test result. Bounded named retry, only for transient fs codes.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rm(workdir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt >= 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
        await realSleep(50 * (attempt + 1));
      }
    }
  }
}

async function listWorkdir(workdir) {
  return (await fs.promises.readdir(workdir)).sort();
}

// Poll until no *.tmp remains (watcher pattern): a SIGKILL can land between a
// child's writeFileSync(tmp) and its rm/rename, leaving a legitimate atomic-
// write temp that only clears once the killed child's last write settles.
// Under --test-concurrency=2 a loaded host delays that settle past an
// immediate assert; poll with a deadline instead of racing it.
async function waitNoTmp(workdir, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let remaining = (await listWorkdir(workdir)).filter((name) => name.endsWith('.tmp'));
  while (remaining.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    remaining = (await listWorkdir(workdir)).filter((name) => name.endsWith('.tmp'));
  }
  return remaining;
}
test('residuo zero: caminho em memoria nao cria temporarios no diretorio de trabalho', async () => {
  await withWorkdir(async (workdir) => {
    const sender = new FakeSender({
      failuresBeforeSuccess: new Map([[2, Infinity]]),
    });
    const { core } = makeCore({ sender });
    await assert.rejects(
      () => core.uploadFile(baseRequest({ maxAttempts: 1 })),
      (err) => err instanceof UploadFailedError,
    );
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});

test('residuo zero: streaming com sucesso fecha todos os handles e limpa o diretorio', async () => {
  await withWorkdir(async (workdir) => {
    const { core, reader, sender } = makeTempStreamingCore(workdir);
    const result = await core.uploadFile(baseRequest());
    assert.equal(result.parts.length, 6);
    assert.equal(sender.successes.length, 6);
    assert.equal(reader.payloads.length, 6);
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});

test('residuo zero: byteLength declarado errado nao chama o remetente e fecha o handle', async () => {
  await withWorkdir(async (workdir) => {
    const { core, reader, sender, checkpointStore } = makeTempStreamingCore(workdir, {
      readerOptions: { declaredLengthDeltaByPart: new Map([[1, 1]]) },
    });
    await assert.rejects(
      () => core.uploadFile(baseRequest()),
      (err) => err instanceof UploadFailedError && err.failedPartIndex === 1,
    );
    assert.ok(!sender.attemptsByPart.has(1));
    assert.equal(reader.payloads.length, 2);
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.deepEqual(await listWorkdir(workdir), []);
    const saved = checkpointStore.records.get('/pasta/arquivo.bin');
    assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0]);
  });
});

test('residuo zero: conexao cortada no meio da stream fecha o handle e preserva checkpoint', async () => {
  await withWorkdir(async (workdir) => {
    const { core, reader, checkpointStore } = makeTempStreamingCore(workdir, {
      senderOptions: { mode: 'cut', failPartIndex: 1 },
    });
    await assert.rejects(
      () => core.uploadFile(baseRequest({ maxAttempts: 1 })),
      (err) => err instanceof UploadFailedError && err.failedPartIndex === 1,
    );
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.deepEqual(await listWorkdir(workdir), []);
    const saved = checkpointStore.records.get('/pasta/arquivo.bin');
    assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0]);
  });
});

test('residuo zero: stream curta adulterada e rejeitada pelo nucleo sem residuo', async () => {
  await withWorkdir(async (workdir) => {
    const { core, reader, sender, checkpointStore } = makeTempStreamingCore(workdir, {
      senderOptions: { mode: 'short', failPartIndex: 1 },
    });
    await assert.rejects(
      () => core.uploadFile(baseRequest()),
      (err) => err instanceof UploadFailedError && err.failedPartIndex === 1,
    );
    assert.deepEqual(sender.successes.map((entry) => entry.partIndex), [0, 1]);
    const saved = checkpointStore.records.get('/pasta/arquivo.bin');
    assert.deepEqual(saved.completedParts.map((part) => part.partIndex), [0]);
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});

test('residuo zero: cancelamento no meio da stream fecha o handle e faz rollback', async () => {
  await withWorkdir(async (workdir) => {
    const controller = new AbortController();
    // Event-driven abort (QA5): abort fires from the sender's chunk hook
    // when part 1's stream is provably mid-flight — payloads.length is then
    // >=2 by construction, never by a winning race against a 5ms timer.
    let abortArmed = false;
    const { core, reader, deleter, checkpointStore } = makeTempStreamingCore(workdir, {
      senderOptions: {
        signal: controller.signal,
        chunkDelayMs: 2,
        onChunk: (plan, receivedBytes) => {
          if (!abortArmed && plan.partIndex === 1 && receivedBytes > 0 && receivedBytes < plan.encSize) {
            abortArmed = true;
            controller.abort();
          }
        },
      },
    });
    await assert.rejects(
      () => core.uploadFile(baseRequest({ signal: controller.signal })),
      (err) => err instanceof UploadCancelledError,
    );
    assert.deepEqual(deleter.deleted, [6000]);
    assert.equal(checkpointStore.records.size, 0);
    assert.ok(reader.payloads.length >= 2);
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});

test('residuo zero: cancelamento durante verifyPartStream preserva msgId remoto para rollback', async () => {
  await withWorkdir(async (workdir) => {
    const controller = new AbortController();
    let releaseVerification;
    let verificationStarted;
    const verificationGate = new Promise((resolve) => { releaseVerification = resolve; });
    const verificationStartedGate = new Promise((resolve) => { verificationStarted = resolve; });
    const sender = {
      async sendPartStream(_plan, payload) {
        for await (const _chunk of payload.openStream()) { /* consume full remote payload */ }
        return { msgId: 8100 };
      },
      async verifyPartStream() {
        verificationStarted();
        await verificationGate;
        throw Object.assign(new Error('verificacao interrompida'), { name: 'AbortError' });
      },
    };
    const { core, reader, deleter, checkpointStore } = makeTempStreamingCore(workdir, { sender });

    const upload = core.uploadFile(baseRequest({ signal: controller.signal }));
    await verificationStartedGate;
    controller.abort();
    releaseVerification();

    await assert.rejects(
      () => upload,
      (error) => error instanceof UploadCancelledError && error.code === 'ECONNABORTED',
    );
    assert.deepEqual(deleter.deleted, [8100]);
    assert.equal(checkpointStore.records.size, 0);
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});

test('residuo zero: falha no ultimo chunk reabre do zero e limpa as duas tentativas', async () => {
  await withWorkdir(async (workdir) => {
    const { core, reader, sender } = makeTempStreamingCore(workdir, {
      senderOptions: { failOnLastChunkByPart: new Map([[1, 1]]) },
    });
    const result = await core.uploadFile(baseRequest({ maxAttempts: 3 }));
    assert.equal(result.parts.length, 6);
    assert.equal(result.retries, 1);
    const partOnePayloads = reader.payloads.filter((payload) => payload.byteLength === MIB);
    assert.equal(reader.payloads.filter((payload) => payload.filePath.includes('part-1-')).length, 2);
    assert.ok(reader.payloads.every((payload) => payload.closed));
    assert.ok(partOnePayloads.length >= 2);
    const expectedHash = nodeCrypto.createHash('sha256');
    expectedHash.update(patternChunk(1, 0, MIB));
    assert.equal(sender.hashesByPart.get(1), expectedHash.digest('hex'));
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});
test('residuo zero: falha no segundo arquivo do lote nao vaza temporarios nem contamina os vizinhos', async () => {
  await withWorkdir(async (workdir) => {
    const { core, reader, sender, checkpointStore } = makeTempStreamingCore(workdir);
    const first = await core.uploadFile(baseRequest({ checkpointKey: '/lote/um.bin' }));
    assert.equal(first.parts.length, 6);
    assert.deepEqual(await listWorkdir(workdir), []);

    sender.mode = 'cut';
    sender.failPartIndex = 1;
    await assert.rejects(
      () => core.uploadFile(baseRequest({
        checkpointKey: '/lote/dois.bin',
        contentDigest: 'digest-lote-2',
        maxAttempts: 1,
      })),
      (err) => err instanceof UploadFailedError && err.failedPartIndex === 1,
    );
    assert.deepEqual(await listWorkdir(workdir), []);
    assert.ok(!checkpointStore.records.has('/lote/um.bin'));
    const savedSecond = checkpointStore.records.get('/lote/dois.bin');
    assert.deepEqual(savedSecond.completedParts.map((part) => part.partIndex), [0]);

    sender.mode = 'ok';
    const third = await core.uploadFile(baseRequest({
      checkpointKey: '/lote/tres.bin',
      contentDigest: 'digest-lote-3',
    }));
    assert.equal(third.parts.length, 6);
    assert.deepEqual(await listWorkdir(workdir), []);
    assert.deepEqual([...checkpointStore.records.keys()], ['/lote/dois.bin']);
    assert.ok(reader.payloads.every((payload) => payload.closed));
  });
});

test('residuo zero: dez uploads concorrentes com metade falhando atribuem cada resultado ao dono certo', async () => {
  await withWorkdir(async (workdir) => {
    const checkpointStore = new MemoryCheckpointStore();
    const deleter = new FakeDeleter();
    const startedAt = Date.now();
    const attempts = [];
    for (let fileIndex = 0; fileIndex < 10; fileIndex += 1) {
      const shouldFail = fileIndex % 2 === 1;
      const sender = new TempStreamingSender(
        shouldFail ? { mode: 'cut', failPartIndex: 2 } : {},
      );
      const reader = new TempStreamingReader(workdir);
      const core = new UploadCore({
        streamReader: reader,
        streamSender: sender,
        deleter,
        checkpointStore,
        sleep: async () => {},
        random: () => 0,
      });
      attempts.push(core.uploadFile({
        checkpointKey: '/lote/arq-' + fileIndex + '.bin',
        totalPlainSize: 3 * MIB + 7,
        contentDigest: 'digest-arq-' + fileIndex,
        partSizeMib: 1,
        concurrency: 2,
        maxAttempts: 1,
      }).then(
        (result) => ({ fileIndex, status: 'fulfilled', result }),
        (error) => ({ fileIndex, status: 'rejected', error }),
      ));
    }
    const settled = await Promise.all(attempts);
    const wallMs = Date.now() - startedAt;
    await realSleep(50);

    const fulfilled = settled.filter((entry) => entry.status === 'fulfilled');
    const rejected = settled.filter((entry) => entry.status === 'rejected');
    assert.deepEqual(fulfilled.map((entry) => entry.fileIndex).sort((a, b) => a - b), [0, 2, 4, 6, 8]);
    assert.deepEqual(rejected.map((entry) => entry.fileIndex).sort((a, b) => a - b), [1, 3, 5, 7, 9]);
    for (const entry of fulfilled) {
      assert.equal(entry.result.checkpointKey, '/lote/arq-' + entry.fileIndex + '.bin');
      assert.equal(entry.result.parts.length, 4);
      assert.ok(Number.isFinite(entry.result.elapsedMs) && entry.result.elapsedMs >= 0);
      assert.ok(!checkpointStore.records.has(entry.result.checkpointKey));
    }
    for (const entry of rejected) {
      assert.ok(entry.error instanceof UploadFailedError);
      const saved = checkpointStore.records.get('/lote/arq-' + entry.fileIndex + '.bin');
      const savedIndexes = saved.completedParts.map((part) => part.partIndex);
      assert.ok(savedIndexes.includes(0) && savedIndexes.includes(1));
      assert.ok(!savedIndexes.includes(2));
    }
    assert.deepEqual(deleter.deleted, []);
    assert.ok(wallMs < 10000, 'lote concorrente demorou ' + wallMs + 'ms');
    assert.deepEqual(await listWorkdir(workdir), []);
  });
});
const { spawn } = require('node:child_process');

function buildChildScript() {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const crypto = require('node:crypto');",
    "const corePath = process.argv[2];",
    "const workdir = process.argv[3];",
    "const markerPath = path.join(workdir, 'child-marker.txt');",
    "function sweepStaleTemps(dir) {",
    "  for (const name of fs.readdirSync(dir)) {",
    "    const isPartTemp = name.indexOf('part-') === 0 && name.endsWith('.tmp');",
    "    if (isPartTemp || name.endsWith('.json.tmp')) fs.rmSync(path.join(dir, name), { force: true });",
    "  }",
    "}",
    "if (corePath === 'sweep') { sweepStaleTemps(workdir); process.exit(0); }",
    "const totalParts = Number(process.argv[4]);",
    "const chunkDelayMs = Number(process.argv[5]);",
    "const killAfter = Number(process.argv[6]);",
    "const pauseEnabled = process.argv[7] !== '0';",
    "const { UploadCore } = require(corePath);",
    "const checkpointPath = path.join(workdir, 'checkpoint.json');",
    "const remotePath = path.join(workdir, 'remote.jsonl');",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "sweepStaleTemps(workdir);",
    "function patternChunk(partIndex, startOffset, length) {",
    "  const chunk = Buffer.allocUnsafe(length);",
    "  for (let i = 0; i < length; i++) chunk[i] = (startOffset + i + partIndex * 7) % 256;",
    "  return chunk;",
    "}",
    "class FileCheckpointStore {",
    "  async loadCheckpoint() { try { return JSON.parse(fs.readFileSync(checkpointPath, 'utf8')); } catch { return null; } }",
    "  async saveCheckpoint(key, record) {",
    "    const tmp = checkpointPath + '.tmp';",
    "    fs.writeFileSync(tmp, JSON.stringify(record));",
    "    fs.renameSync(tmp, checkpointPath);",
    "  }",
    "  async clearCheckpoint() { fs.rmSync(checkpointPath, { force: true }); }",
    "}",
    "class Payload {",
    "  constructor(filePath, byteLength, partIndex) { this.filePath = filePath; this.byteLength = byteLength; this.partIndex = partIndex; this.bytesRead = 0; this.created = false; }",
    "  async *openStream() {",
    "    if (!this.created) { fs.writeFileSync(this.filePath, patternChunk(this.partIndex, 0, this.byteLength)); this.created = true; }",
    "    const stream = fs.createReadStream(this.filePath, { highWaterMark: 262144 });",
    "    for await (const c of stream) { this.bytesRead += c.length; yield c; }",
    "  }",
    "  async close() { await fs.promises.rm(this.filePath, { force: true }); }",
    "}",
    "let pauseArmed = false;",
    "class TempReader {",
    "  constructor() { this.counter = 0; }",
    "  async openPart(plan) {",
    "    const filePath = path.join(workdir, 'part-' + plan.partIndex + '-' + process.pid + '-' + this.counter + '.tmp');",
    "    this.counter += 1;",
    "    return new Payload(filePath, plan.encSize, plan.partIndex);",
    "  }",
    "}",
    "class RemoteSender {",
    "  async sendPartStream(plan, payload) {",
    "    fs.writeFileSync(markerPath, 'enter part=' + plan.partIndex);",
    "    if (pauseArmed) { pauseArmed = false; fs.writeFileSync(markerPath, 'paused part=' + plan.partIndex); await sleep(3000); }",
    "    const hash = crypto.createHash('sha256');",
    "    for await (const chunk of payload.openStream()) {",
    "      hash.update(chunk);",
    "      if (chunkDelayMs > 0) await sleep(chunkDelayMs);",
    "    }",
    "    const line = JSON.stringify({ partIndex: plan.partIndex, plainSize: plan.plainSize, encSize: plan.encSize, sha256: hash.digest('hex') }) + '\\n';",
    "    fs.appendFileSync(remotePath, line);",
    // Audit item 18 standardization: synchronous marker at the two kill
    // windows. Mid-consume self-kill fires at appended part==killAfter
    // (inside sendPartStream, BEFORE recordCompleted persists the
    // checkpoint): remote holds killAfter+1 lines, checkpoint killAfter,
    // and the in-flight part's .tmp (created by openPart) is the 1 allowed
    // residue. Asserts in the mid-consume test encode exactly this window.
    "    fs.writeFileSync(markerPath, 'appended part=' + plan.partIndex);",
    "    if (!pauseEnabled && killAfter > 0 && plan.partIndex === killAfter) { fs.writeFileSync(markerPath, 'selfkill part=' + plan.partIndex); process.exit(98); }",
    "    return { msgId: 7000 + plan.partIndex };",
    "  }",
    "}",
    "(async () => {",
    "  const core = new UploadCore({",
    "    streamReader: new TempReader(),",
    "    streamSender: new RemoteSender(),",
    "    checkpointStore: new FileCheckpointStore(),",
    "    sleep: async () => {},",
    "    random: () => 0,",
    "  });",
    "  await core.uploadFile({",
    "    checkpointKey: '/filho-trial.bin',",
    "    totalPlainSize: totalParts * 1048576,",
    "    contentDigest: 'digest-filho',",
    "    partSizeMib: 1,",
    "    concurrency: 1,",
    "    maxAttempts: 1,",
    "    onProgress: (p) => {",
    "      console.log('DONE ' + p.completedParts);",
    "      if (pauseEnabled && killAfter > 0 && p.completedParts === killAfter) pauseArmed = true;",
    "    },",
    "  });",
    "  console.log('FINISHED');",
    "})().catch((err) => { console.error('CHILD_ERROR ' + err.message); process.exitCode = 1; });",
    "",
  ].join('\n');
}

// Audit item 18 standardization (mold 400cdcd): the upload-child kills
// used to race a 5ms tempWatch poll watching for the next part's .tmp.
// Now the child writes synchronous markers; the parent kills only on the
// marker event — the paused syncpoint (pause family) or the child's own
// self-kill at appended==target (mid-consume family). Poll removed.
function readUploadMarker(workdir) {
  try {
    return fs.readFileSync(path.join(workdir, 'child-marker.txt'), 'utf8').trim();
  } catch {
    return '';
  }
}

async function runChildUpload(workdir, corePath, killAfterTarget, pauseEnabled = true) {
  const scriptPath = path.join(workdir, 'child-upload.js');
  fs.writeFileSync(scriptPath, buildChildScript());
  fs.rmSync(path.join(workdir, 'child-marker.txt'), { force: true });
  const child = spawn(
    process.execPath,
    [scriptPath, corePath, workdir, '40', '3', String(killAfterTarget), pauseEnabled ? '1' : '0'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let doneSeen = 0;
  let buffer = '';
  let killSent = false;
  let markerPoll = null;
  const exitPromise = new Promise((resolve) => {
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('DONE ')) doneSeen += 1;
      }
    });
    if (killAfterTarget > 0 && pauseEnabled) {
      // pause family: kill ONLY at the child's paused syncpoint (written
      // synchronously when the pause arms, after exactly killAfterTarget
      // parts are DONE+appended). Marker poll reads events, not counts.
      markerPoll = setInterval(() => {
        if (killSent) return;
        if (/^paused part=\d+$/.test(readUploadMarker(workdir))) {
          killSent = true;
          child.kill('SIGKILL');
        }
      }, 5);
    }
    // mid-consume family (pauseEnabled=false): the child self-kills at its
    // appended syncpoint (exit 98) — parent needs no kill at all.
    child.on('exit', (code, signal) => {
      if (markerPoll) clearInterval(markerPoll);
      resolve({ code, signal, doneSeen });
    });
  });
  const guard = setTimeout(() => {
    if (!killSent) {
      killSent = true;
      child.kill('SIGKILL');
    }
  }, 20000);
  const outcome = await exitPromise;
  clearTimeout(guard);
  return outcome;
}

async function readTrialState(workdir) {
  const names = await fs.promises.readdir(workdir);
  const tempNames = names.filter((name) => name.endsWith('.tmp'));
  let checkpointCount = 0;
  let checkpointIndexes = [];
  if (names.includes('checkpoint.json')) {
    const record = JSON.parse(await fs.promises.readFile(path.join(workdir, 'checkpoint.json'), 'utf8'));
    for (const part of record.completedParts) {
      assert.equal(part.plainSize, MIB);
      assert.equal(part.encSize, MIB);
    }
    checkpointIndexes = record.completedParts.map((part) => part.partIndex).sort((a, b) => a - b);
    checkpointCount = checkpointIndexes.length;
  }
  let remoteLines = [];
  if (names.includes('remote.jsonl')) {
    const raw = await fs.promises.readFile(path.join(workdir, 'remote.jsonl'), 'utf8');
    remoteLines = raw.split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line));
  }
  const remoteIndexes = remoteLines.map((line) => line.partIndex);
  return {
    tempNames,
    tempResidue: tempNames.length,
    checkpointCount,
    checkpointIndexes,
    remoteLines,
    remoteCount: remoteLines.length,
    remoteUnique: new Set(remoteIndexes).size,
    remoteIndexes,
  };
}
for (const killAfter of [5, 12, 20, 28, 35]) {
  test('filho morto apos ' + killAfter + ' partes: residuo limitado, estado consistente, rerun sem duplicar nem perder', { timeout: 30000 }, async () => {
    await withWorkdir(async (workdir) => {
      const corePath = path.join(__dirname, '..', 'src', 'cli', 'upload-core.js');
      const first = await runChildUpload(workdir, corePath, killAfter);
      assert.equal(first.signal, 'SIGKILL');
      assert.ok(first.doneSeen >= killAfter);

      const afterKill = await readTrialState(workdir);
      assert.equal(afterKill.tempResidue, 0, 'residuais apos a morte: ' + afterKill.tempNames.join(','));
      assert.equal(afterKill.checkpointCount, killAfter);
      assert.deepEqual(afterKill.checkpointIndexes, [...Array(killAfter).keys()]);
      assert.equal(afterKill.remoteUnique, afterKill.remoteCount);
      assert.ok(afterKill.remoteCount >= afterKill.checkpointCount);
      assert.ok(afterKill.remoteCount <= afterKill.checkpointCount + 1);

      const second = await runChildUpload(workdir, corePath, 0);
      assert.equal(second.code, 0);

      const afterRerun = await readTrialState(workdir);
      assert.equal(afterRerun.tempResidue, 0, 'residuais apos rerun: ' + afterRerun.tempNames.join(','));
      assert.equal(afterRerun.checkpointCount, 0);
      assert.equal(afterRerun.remoteCount, 40);
      assert.equal(afterRerun.remoteUnique, 40);
      assert.deepEqual(
        afterRerun.remoteIndexes.slice().sort((a, b) => a - b),
        [...Array(40).keys()],
      );
      for (const line of afterRerun.remoteLines) {
        const expectedHash = nodeCrypto.createHash('sha256');
        expectedHash.update(patternChunk(line.partIndex, 0, line.encSize));
        assert.equal(line.sha256, expectedHash.digest('hex'));
      }
    });
  });
}
async function runChildSweep(workdir) {
  const scriptPath = path.join(workdir, 'child-upload.js');
  const child = spawn(process.execPath, [scriptPath, 'sweep', workdir], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve) => {
    const guard = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.on('exit', (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal });
    });
  });
}

for (const killAfter of [8, 24]) {
  test('filho morto no meio do consumo apos ' + killAfter + ': residuo 1 limitado, sweep zera, rerun sem duplicar', { timeout: 30000 }, async () => {
    await withWorkdir(async (workdir) => {
      const corePath = path.join(__dirname, '..', 'src', 'cli', 'upload-core.js');
      const first = await runChildUpload(workdir, corePath, killAfter, false);
      // Mid-consume self-kill syncpoint exits 98 (abrupt death, no cleanup);
      // parent SIGKILL backstop would be signal — either proves abrupt death.
      assert.ok(first.signal === 'SIGKILL' || first.code === 98,
        `filho deve morrer no syncpoint (signal=${first.signal} code=${first.code})`);

      const afterKill = await readTrialState(workdir);
      assert.equal(afterKill.tempResidue, 1, 'residuais apos a morte: ' + afterKill.tempNames.join(','));
      // Syncpoint deterministico (audit 18): self-kill dentro de
      // sendPartStream da parte killAfter, apos o append em remote.jsonl e
      // ANTES de recordCompleted persistir o checkpoint dessa parte.
      // Logo: remote = checkpoint + 1 por construcao — a mesma janela que o
      // poll antigo lia correndo; agora e o ponto exato do kill.
      assert.equal(afterKill.checkpointCount, killAfter);
      assert.deepEqual(afterKill.checkpointIndexes, [...Array(killAfter).keys()]);
      assert.equal(afterKill.remoteCount, killAfter + 1);
      assert.equal(afterKill.remoteUnique, afterKill.remoteCount);

      const sweep = await runChildSweep(workdir);
      assert.equal(sweep.code, 0);
      assert.equal((await readTrialState(workdir)).tempResidue, 0);

      const second = await runChildUpload(workdir, corePath, 0, false);
      assert.equal(second.code, 0);
      const afterRerun = await readTrialState(workdir);
      assert.equal(afterRerun.tempResidue, 0);
      assert.equal(afterRerun.checkpointCount, 0);
      // A parte morta no syncpoint ja esta em remote.jsonl mas fora do
      // checkpoint: o rerun a reenvia (novo msgId logico, mesmo indice) —
      // duplicidade de LINHA por indice e a semantica real do resume;
      // a unicidade garantida e por indice no conjunto final (keys 0..39).
      assert.equal(afterRerun.remoteCount, 41);
      assert.equal(afterRerun.remoteUnique, 40, 'indices logicos 0..39 exatamente uma vez cada no conjunto');
      // Unico indice repetido = o da parte morta no syncpoint (reescrita no
      // rerun); o conjunto logico e exatamente 0..39.
      assert.deepEqual(
        [...new Set(afterRerun.remoteIndexes)].sort((a, b) => a - b),
        [...Array(40).keys()],
      );
      const duplicated = afterRerun.remoteIndexes.filter((idx, pos) => afterRerun.remoteIndexes.indexOf(idx) !== pos);
      assert.deepEqual(duplicated, [killAfter], 'so a parte do syncpoint repete (appended sem checkpoint)');
      for (const line of afterRerun.remoteLines) {
        const expectedHash = nodeCrypto.createHash('sha256');
        expectedHash.update(patternChunk(line.partIndex, 0, line.encSize));
        assert.equal(line.sha256, expectedHash.digest('hex'));
      }
    });
  });
}
const { SyncJournalStore } = require('../src/cfapi/sync-journal');

function buildJobChildScript() {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const jobsLibPath = process.argv[2];",
    "const journalLibPath = process.argv[3];",
    "const workdir = process.argv[4];",
    "const totalItems = Number(process.argv[5]);",
    "const killAfter = Number(process.argv[6]);",
    "const mode = process.argv[7];",
    "const markerPath = path.join(workdir, 'child-marker.txt');",
    "function sweepStaleTemps(dir) {",
    "  for (const name of fs.readdirSync(dir)) {",
    "    if (name.endsWith('.tmp')) fs.rmSync(path.join(dir, name), { force: true });",
    "  }",
    "}",
    "sweepStaleTemps(workdir);",
    "if (mode === 'sweep') process.exit(0);",
    "const { SyncJobService } = require(jobsLibPath);",
    "const { SyncJournalStore } = require(journalLibPath);",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const executedPath = path.join(workdir, 'executed.jsonl');",
    "const journal = new SyncJournalStore(path.join(workdir, 'journal.json'));",
    "function executedSet() {",
    "  const set = new Set();",
    "  try {",
    "    for (const line of fs.readFileSync(executedPath, 'utf8').split('\\n')) {",
    "      if (line.length > 0) set.add(line.trim());",
    "    }",
    "  } catch { }",
    "  return set;",
    "}",
    "function itemNames() {",
    "  const names = [];",
    "  for (let i = 0; i < totalItems; i++) names.push('item-' + String(i).padStart(2, '0') + '.txt');",
    "  return names;",
    "}",
    "function probeFor(p) { return { path: p, exists: true, isPlaceholder: false, hydrated: true }; }",
    "function entryFor(p) { return { path: p, type: 'file', exists: true, size: 10, mtimeMs: 100, metadataKnown: true }; }",
    "let pauseArmed = false;",
    "let executedCount = executedSet().size;",
    "const service = new SyncJobService({",
    "  async getSnapshot() {",
    "    const names = itemNames();",
    "    return {",
    "      syncRootPath: 'C:\\\\SyncRoot',",
    "      indexRevision: 4,",
    "      remoteEntries: [],",
    "      baseEntries: [],",
    "      localEntries: names.map(entryFor),",
    "      probes: names.map(probeFor),",
    "    };",
    "  },",
    "  async uploadLocal(relPath) {",
    "    const alreadyExecuted = executedSet().has(relPath);",
    // QA5 hardening: synchronous event marker. Parent kills only at
    // deterministic syncpoints below, never on a racing count poll.
    "    fs.writeFileSync(markerPath, 'enter ' + mode + ' ' + relPath + ' dup=' + alreadyExecuted);",
    "    if (alreadyExecuted) {",
    // Rerun reconciliation: executed-but-unjournalized item (killed between
    // append and save) is journalized now, then skipped — never lost/duplicated.
    "      if (!journal.get(relPath)) { journal.upsert({ path: relPath, type: 'file', remoteFileId: 'rem-' + relPath, size: 10, remoteMtimeMs: 100, localFileId: 'loc-' + relPath, lastUsn: 0, localMtimeMs: 100, pinState: 'unspecified', hydrated: true, inSync: true, lastError: null, conflictOrigin: null }); journal.saveSync(); }",
    "      return { ok: true };",
    "    }",
    "    if (pauseArmed) { pauseArmed = false; fs.writeFileSync(markerPath, 'paused ' + relPath); await sleep(3000); }",
    "    const tmpFile = path.join(workdir, 'item-' + relPath + '.tmp');",
    "    fs.writeFileSync(tmpFile, 'payload:' + relPath);",
    "    await sleep(25);",
    "    fs.appendFileSync(executedPath, relPath + '\\n');",
    "    executedCount += 1;",
    "    fs.writeFileSync(markerPath, 'appended ' + relPath + ' count=' + executedCount);",
    // QA5 self-kill syncpoint: deterministic kill inside THIS item's
    // appended-but-unsaved window (no parent poll race). Parent backstop
    // only fires at target+2 if this somehow fails to kill. Windows has no
    // SIGKILL delivery to self via process.kill signal name in all Node
    // builds — exit(99) is the deterministic equivalent of abrupt death
    // here (no cleanup, no finally); parent treats 99 as killed-by-syncpoint.
    "    if (mode === 'miditem' && killAfter > 0 && executedCount === killAfter + 1) { fs.writeFileSync(markerPath, 'selfkill ' + relPath + ' count=' + executedCount); process.exit(99); }",
    "    journal.upsert({ path: relPath, type: 'file', remoteFileId: 'rem-' + relPath, size: 10, remoteMtimeMs: 100, localFileId: 'loc-' + relPath, lastUsn: 0, localMtimeMs: 100, pinState: 'unspecified', hydrated: true, inSync: true, lastError: null, conflictOrigin: null });",
    "    journal.saveSync();",
    "    fs.writeFileSync(markerPath, 'saved ' + relPath + ' count=' + executedCount);",
    "    await fs.promises.rm(tmpFile, { force: true });",
    "    if (mode === 'pause' && killAfter > 0 && executedCount === killAfter) pauseArmed = true;",
    "    return { ok: true };",
    "  },",
    "  async getPlaceholder(p) { return probeFor(p); },",
    "  async materializePlaceholder() { },",
    "  async hydratePlaceholder() { },",
    "  newId: (() => { let n = 0; return () => 'job-' + (++n); })(),",
    "});",
    "(async () => {",
    "  console.log('GHOST ' + (service.getStatus('job-1') === null ? 'null' : 'found'));",
    "  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });",
    "  if (preview.status !== 'ready') { console.log('PREVIEW ' + preview.status); process.exitCode = 2; return; }",
    "  console.log('PREVIEW ready ' + preview.eligibleItems);",
    "  const started = await service.start(preview.planId, preview.planRevision);",
    "  if (started.status !== 'started') { console.log('START ' + started.status); process.exitCode = 2; return; }",
    "  console.log('STARTED ' + started.jobId);",
    "  for (;;) {",
    "    const snap = service.getStatus(started.jobId);",
    "    if (!snap) break;",
    "    if (snap.state === 'completed' || snap.state === 'partial' || snap.state === 'failed' || snap.state === 'cancelled') {",
    "      console.log('JOB_STATE ' + snap.state);",
    "      break;",
    "    }",
    "    await sleep(10);",
    "  }",
    "})().catch((err) => { console.error('CHILD_ERROR ' + err.message); process.exitCode = 1; });",
    "",
  ].join('\n');
}

function readExecutedLines(workdir) {
  try {
    return fs.readFileSync(path.join(workdir, 'executed.jsonl'), 'utf8')
      .split('\n').filter((line) => line.length > 0).map((line) => line.trim());
  } catch {
    return [];
  }
}

function readJournalCount(workdir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(workdir, 'journal.json'), 'utf8'));
    return Object.keys(parsed.entries || {}).length;
  } catch {
    return 0;
  }
}

function loadJournalPaths(workdir) {
  const store = new SyncJournalStore(path.join(workdir, 'journal.json'));
  return store.list().map((entry) => entry.path).sort();
}

// QA5-HARDENING: kill only on the child's synchronous marker events.
// Count polls race append->save and produced 19!==20 / 9!==8 under load.
function readChildMarker(workdir) {
  try {
    return fs.readFileSync(path.join(workdir, 'child-marker.txt'), 'utf8').trim();
  } catch {
    return '';
  }
}

function markerCount(marker, phase) {
  const match = new RegExp('^' + phase + ' \\S+ count=(\\d+)$').exec(marker);
  return match ? Number(match[1]) : null;
}

async function runJobChild(workdir, mode, killAfterTarget) {
  const scriptPath = path.join(workdir, 'child-jobs.js');
  fs.writeFileSync(scriptPath, buildJobChildScript());
  // Stale marker from a previous child in same workdir must not trigger
  // an early kill in this run.
  fs.rmSync(path.join(workdir, 'child-marker.txt'), { force: true });
  const jobsLib = path.join(__dirname, '..', 'src', 'cfapi', 'sync-jobs.js');
  const journalLib = path.join(__dirname, '..', 'src', 'cfapi', 'sync-journal.js');
  const child = spawn(
    process.execPath,
    [scriptPath, jobsLib, journalLib, workdir, '20', String(killAfterTarget), mode],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const lines = [];
  let buffer = '';
  let killSent = false;
  const poll = setInterval(() => {
    if (killAfterTarget <= 0 || killSent) return;
    const marker = readChildMarker(workdir);
    let reached = false;
    if (mode === 'pause') {
      // 'paused' is written synchronously at the top of the paused item,
      // after exactly killAfterTarget items are appended AND saved.
      reached = /^paused \S+$/.test(marker);
    } else {
      // miditem: child self-kills at its own appended syncpoint (see
      // uploadLocal: appended count==target+1 -> process.kill(SIGKILL)).
      // Parent poll kept only as backstop if the child somehow runs past
      // target+2 without dying.
      const appended = markerCount(marker, 'appended');
      reached = appended !== null && appended >= killAfterTarget + 2;
    }
    if (reached) {
      killSent = true;
      child.kill('SIGKILL');
    }
  }, 5);
  const exitPromise = new Promise((resolve) => {
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const parts = buffer.split('\n');
      buffer = parts.pop() || '';
      for (const line of parts) {
        if (line.length > 0) lines.push(line);
      }
    });
    child.on('exit', (code, signal) => resolve({ code, signal, lines }));
  });
  const guard = setTimeout(() => {
    if (!killSent) {
      killSent = true;
      child.kill('SIGKILL');
    }
  }, 20000);
  const outcome = await exitPromise;
  clearTimeout(guard);
  clearInterval(poll);
  return outcome;
}

async function runJobSweep(workdir) {
  const scriptPath = path.join(workdir, 'child-jobs.js');
  const jobsLib = path.join(__dirname, '..', 'src', 'cfapi', 'sync-jobs.js');
  const journalLib = path.join(__dirname, '..', 'src', 'cfapi', 'sync-journal.js');
  const child = spawn(
    process.execPath,
    [scriptPath, jobsLib, journalLib, workdir, '0', '0', 'sweep'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return new Promise((resolve) => {
    const guard = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.on('exit', (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal });
    });
  });
}
test('syncjobs: filho morto na pausa nao deixa job fantasma nem residuo e rerun conclui sem duplicar', { timeout: 30000 }, async () => {
  await withWorkdir(async (workdir) => {
    const first = await runJobChild(workdir, 'pause', 8);
    assert.equal(first.signal, 'SIGKILL');
    assert.ok(first.lines.includes('GHOST null'));
    assert.ok(first.lines.some((line) => line.startsWith('PREVIEW ready 20')));

    // Mesmo instante instável do teste miditem sob carga: o .tmp do item em
    // pausa pode ainda estar no disco quando o pai lê. Sincroniza no evento
    // (waitNoTmp) antes de comparar contagens; a garantia (zero resíduo,
    // journal == executados) não muda. (Conflito #5 prep/p4-land, hunk pausa:
    // lado develop = este comentário + waitNoTmp; lado f6bc6df vazio porque a
    // linha já existia na base a788124 — preservado o contrato de develop.)
    assert.deepEqual(await waitNoTmp(workdir), []);
    const executedAfterKill = readExecutedLines(workdir);
    assert.equal(executedAfterKill.length, 8);
    assert.equal(new Set(executedAfterKill).size, 8);
    assert.deepEqual(loadJournalPaths(workdir), executedAfterKill.slice().sort());

    const second = await runJobChild(workdir, 'pause', 0);
    assert.equal(second.code, 0);
    assert.ok(second.lines.includes('GHOST null'));
    assert.ok(second.lines.includes('JOB_STATE completed'));
    const executedFinal = readExecutedLines(workdir);
    assert.equal(executedFinal.length, 20);
    assert.equal(new Set(executedFinal).size, 20);
    assert.equal(loadJournalPaths(workdir).length, 20);
    assert.deepEqual(await waitNoTmp(workdir), []);
  });
});

test('syncjobs: filho morto no meio do item deixa temporarios limitados, sweep zera e rerun conclui sem duplicar', { timeout: 30000 }, async () => {
  await withWorkdir(async (workdir) => {
    const first = await runJobChild(workdir, 'miditem', 14);
    // Self-kill syncpoint exits 99 on Windows (no SIGKILL-to-self delivery);
    // abrupt death with no cleanup is the contract under test either way.
    assert.ok(first.signal === 'SIGKILL' || first.code === 99,
      `filho deve morrer no syncpoint (signal=${first.signal} code=${first.code})`);
    assert.ok(first.lines.includes('GHOST null'));

    // Conflito #5 prep/p4-land, hunk miditem: lado develop = poll
    // journal==executed (teto 5s) + faixa 14..16; lado f6bc6df = syncpoint
    // por marker aprovado (Review-HardeningSyncjobs). Prevalece o syncpoint:
    // o poll lia o instante instável pós-kill (fonte do 19!==20); o self-kill
    // em appended count=15 torna a contagem exata por construção. O rerun
    // reconcilia o item executado-mas-não-journalizado (journal==executed-1).
    const executedAfterKill = readExecutedLines(workdir);
    assert.equal(executedAfterKill.length, 15,
      'executados apos a morte (self-kill syncpoint): ' + executedAfterKill.length);
    const journalAfterKill = loadJournalPaths(workdir);
    assert.equal(new Set(executedAfterKill).size, executedAfterKill.length);
    assert.ok(
      journalAfterKill.length === executedAfterKill.length
        || journalAfterKill.length === executedAfterKill.length - 1,
      'journal=' + journalAfterKill.length + ' executados=' + executedAfterKill.length,
    );
    const tmpAfterKill = (await listWorkdir(workdir)).filter((name) => name.endsWith('.tmp'));
    assert.ok(tmpAfterKill.length <= 2, 'temporarios apos a morte: ' + tmpAfterKill.join(','));

    const sweep = await runJobSweep(workdir);
    assert.equal(sweep.code, 0);
    assert.deepEqual(
      (await listWorkdir(workdir)).filter((name) => name.endsWith('.tmp')),
      [],
    );

    const second = await runJobChild(workdir, 'pause', 0);
    assert.equal(second.code, 0);
    assert.ok(second.lines.includes('GHOST null'));
    assert.ok(second.lines.includes('JOB_STATE completed'));
    const executedFinal = readExecutedLines(workdir);
    assert.equal(executedFinal.length, 20);
    assert.equal(new Set(executedFinal).size, 20);
    assert.equal(loadJournalPaths(workdir).length, 20);
    assert.deepEqual(
      (await listWorkdir(workdir)).filter((name) => name.endsWith('.tmp')),
      [],
    );
  });
});
// Hook verify do streaming (lote 6/implementacao): verifyPartStream opcional
// chamado apos validar msgId/bytes e antes de persistir a parte no checkpoint.
class VerifyingStreamSender {
  constructor(options = {}) {
    this.corruptPartIndex = options.corruptPartIndex ?? -1;
    this.nextMsgId = 6000;
    this.attemptsByPart = new Map();
    this.storedByMsgId = new Map();
    this.sentDigestByPart = new Map();
    this.verifyCalls = [];
    this.deletedMsgIds = [];
  }

  async sendPartStream(plan, payload) {
    const attempts = (this.attemptsByPart.get(plan.partIndex) || 0) + 1;
    this.attemptsByPart.set(plan.partIndex, attempts);
    const chunks = [];
    for await (const chunk of payload.openStream()) chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    this.sentDigestByPart.set(plan.partIndex, nodeCrypto.createHash('sha256').update(data).digest('hex'));
    if (plan.partIndex === this.corruptPartIndex && data.length > 0) data[0] ^= 0xff;
    const msgId = this.nextMsgId;
    this.nextMsgId += 1;
    this.storedByMsgId.set(msgId, data);
    return { msgId };
  }

  async verifyPartStream(plan, payload, msgId) {
    this.verifyCalls.push(plan.partIndex);
    const stored = this.storedByMsgId.get(msgId);
    const actualDigest = stored ? nodeCrypto.createHash('sha256').update(stored).digest('hex') : null;
    if (actualDigest !== this.sentDigestByPart.get(plan.partIndex)) {
      this.deletedMsgIds.push(msgId);
      this.storedByMsgId.delete(msgId);
      throw Object.assign(
        new Error('Verificação de integridade falhou na parte ' + (plan.partIndex + 1)),
        { code: 'integrity-verification-failed', retryable: false },
      );
    }
  }
}

test('streaming com verifyPartStream limpo verifica todas as partes antes de persistir e conclui', async () => {
  const streamSender = new VerifyingStreamSender();
  const { core, checkpointStore } = makeStreamingCore({ streamSender });
  const result = await core.uploadFile(baseRequest());
  assert.equal(result.parts.length, 6);
  assert.deepEqual(streamSender.verifyCalls, [0, 1, 2, 3, 4, 5]);
  assert.equal(checkpointStore.records.size, 0, 'checkpoint limpo apos o sucesso');
  assert.ok(checkpointStore.clears >= 1);
});

test('streaming com parte corrompida em transito rejeita tipado, nao persiste a parte corrompida e a apaga', async () => {
  const streamSender = new VerifyingStreamSender({ corruptPartIndex: 1 });
  const { core, checkpointStore } = makeStreamingCore({ streamSender });
  await assert.rejects(
    () => core.uploadFile(baseRequest()),
    (error) => {
      const typed = error instanceof UploadFailedError ? error.cause : error;
      return Boolean(typed) && typed.code === 'integrity-verification-failed' && typed.retryable === false;
    },
  );
  assert.equal(streamSender.attemptsByPart.get(1), 1, 'erro nao-retentavel nao reenvia a parte corrompida');
  assert.deepEqual(streamSender.verifyCalls, [0, 1]);
  assert.deepEqual(streamSender.deletedMsgIds, [6001]);
  assert.equal(streamSender.storedByMsgId.has(6001), false);
  const persisted = checkpointStore.records.get('/pasta/arquivo.bin');
  assert.ok(persisted, 'checkpoint das partes boas persiste para retomada');
  assert.deepEqual(persisted.completedParts.map((part) => part.partIndex), [0]);
  assert.deepEqual(persisted.completedParts.map((part) => part.msgId), [6000]);
  assert.equal(checkpointStore.clears, 0, 'checkpoint nao e limpo apos a falha');
});

test('streaming sem verifyPartStream mantem o comportamento atual e conclui sem verificar', async () => {
  const { core, streamSender } = makeStreamingCore({});
  assert.equal(typeof streamSender.verifyPartStream, 'undefined');
  const result = await core.uploadFile(baseRequest());
  assert.equal(result.parts.length, 6);
});

test('UploadCore rejeita portas de bytes e de streaming coexistindo (precedencia fail-closed)', () => {
  const bytePorts = {
    reader: { async readPart() { return new Uint8Array(); } },
    sender: { async sendPart() { return { msgId: 1 }; } },
  };
  const streamPorts = {
    streamReader: new FakeStreamingReader(),
    streamSender: new FakeStreamingSender(),
  };
  assert.throws(
    () => new UploadCore({ ...bytePorts, ...streamPorts }),
    { name: 'TypeError', message: /coexistir/ },
  );
  assert.throws(
    () => new UploadCore({ reader: bytePorts.reader, ...streamPorts }),
    { name: 'TypeError', message: /coexistir/ },
  );
  assert.throws(
    () => new UploadCore({ sender: bytePorts.sender, ...streamPorts }),
    { name: 'TypeError', message: /coexistir/ },
  );
});
