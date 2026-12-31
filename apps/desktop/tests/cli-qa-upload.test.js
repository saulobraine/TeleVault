'use strict';
// QA de upload/download da CLI com fakes em memória e arquivos sintéticos em TEMP.
// Cobre o que tests/televault-cli.test.js ainda não cobre: >2 GiB sintético,
// retomada com mismatch de conteúdo, rollback sem commit, concorrência
// same-process, download adulterado/sem chave preservando o destino, ranges.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE, encryptedSizeForPlain } = require('../src/crypto');
const { executeCommand, createDeltaCheckpointPort, readDeltaCheckpointBase } = require('../scripts/televault-cli');

function createFakeStorage(masterKey, options = {}) {
  let nextMsgId = 1000;
  const messages = new Map();
  const backups = [];
  const readRangeCalls = [];
  let uploadCalls = 0;
  let uploadedBytes = 0;

  const storage = {
    messages,
    backups,
    readRangeCalls,
    get uploadCalls() { return uploadCalls; },
    get uploadedBytes() { return uploadedBytes; },
    peer: { channelId: 1n, accessHash: 2n },
    client: {
      async invoke(req) {
        if (req && req.className === 'channels.GetFullChannel') {
          return { fullChat: { ttlPeriod: 604800 } };
        }
        return { updates: [] };
      },
    },
    async ensureChannel() {
      return { id: '1', hash: '2', title: 'TeleVault', created: false };
    },
    async uploadFile(localPath) {
      uploadCalls++;
      if (options.failOnUploadCall === uploadCalls) throw new Error('TRANSIENT_NET');
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const msgId = ++nextMsgId;
      if (options.discard) {
        let size = 0;
        for await (const chunk of fs.createReadStream(localPath)) size += chunk.length;
        uploadedBytes += size;
        messages.set(msgId, { discarded: true, size });
        return { msgId };
      }
      const data = fs.readFileSync(localPath);
      uploadedBytes += data.length;
      messages.set(msgId, data);
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      readRangeCalls.push({ msgId: part.msgId, start, end, partIndex: cryptoCtx ? cryptoCtx.partIndex : null });
      const raw = messages.get(part.msgId);
      assert.ok(raw && Buffer.isBuffer(raw), `mensagem ${part.msgId} não encontrada`);
      if (!cryptoCtx) {
        yield raw.subarray(start, end + 1);
        return;
      }
      const blocks = [];
      let offset = 0;
      let blockIndex = 0;
      while (offset < raw.length) {
        const slice = raw.subarray(offset, Math.min(raw.length, offset + ENC_BLOCK_SIZE));
        blocks.push(decryptBlock(cryptoCtx.fileKey, slice, {
          fileId: cryptoCtx.fileId,
          partIndex: cryptoCtx.partIndex ?? 0,
          blockIndex,
        }));
        offset += slice.length;
        blockIndex++;
      }
      yield Buffer.concat(blocks).subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex(json, _tmpDir, key) {
      backups.push({ rev: json.rev, matchesKey: key ? key.equals(masterKey) : false });
      return 9000 + backups.length;
    },
  };
  return storage;
}

function makeDeps(dir, storage, masterKey, partSizeMib) {
  return {
    storage,
    probeLocalSafety: async () => 'safe-local',
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    masterKey,
    tmpDir: dir,
    partSizeMib,
    log: () => {},
  };
}

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('upload multi-parte rápido cifra todas as partes, limpa checkpoint e valida bytes cifrados', async () => {
  const dir = makeTemp('tv-cli-qa-fast-multi-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey, { discard: true });
  const deps = makeDeps(dir, storage, masterKey, 1);
  const srcFile = path.join(dir, 'multi.bin');
  const totalPlain = 3 * 1024 ** 2 + 17 * 1024;
  try {
    fs.writeFileSync(srcFile, crypto.randomBytes(totalPlain));
    const result = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/multi.bin' },
      deps,
    );
    const partPlainSizes = [1024 ** 2, 1024 ** 2, 1024 ** 2, 17 * 1024];
    const expectedUploaded = partPlainSizes.reduce(
      (sum, plainSize) => sum + encryptedSizeForPlain(plainSize),
      0,
    );
    assert.equal(result.size, totalPlain);
    assert.equal(result.parts, partPlainSizes.length);
    assert.equal(storage.uploadCalls, partPlainSizes.length);
    assert.equal(storage.uploadedBytes, expectedUploaded);
    const node = deps.index.get('/vps/multi.bin');
    assert.ok(node && node.fileId && node.wrappedKey);
    assert.equal(node.parts.length, partPlainSizes.length);
    assert.equal(await deps.checkpointStore.load('/vps/multi.bin'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'upload sintético >2 GiB cifra todas as partes, limpa checkpoint e registra vazão',
  { skip: process.env.TV_QA_HEAVY === '1' ? false : 'defina TV_QA_HEAVY=1 para executar o upload real >2 GiB' },
  async (t) => {
  const dir = makeTemp('tv-cli-qa-big-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey, { discard: true });
  const deps = makeDeps(dir, storage, masterKey, 256);
  const srcFile = path.join(dir, 'huge.bin');
  const totalPlain = 2 * 1024 ** 3 + 3 * 1024 ** 2;
  try {
    const fd = fs.openSync(srcFile, 'w');
    fs.ftruncateSync(fd, totalPlain);
    fs.closeSync(fd);

    const startedAt = Date.now();
    const result = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/huge.bin' },
      deps,
    );
    const elapsedMs = Date.now() - startedAt;

    const partPlainSizes = [];
    for (let offset = 0; offset < totalPlain; offset += 256 * 1024 ** 2) {
      partPlainSizes.push(Math.min(256 * 1024 ** 2, totalPlain - offset));
    }
    const expectedUploaded = partPlainSizes.reduce(
      (sum, plainSize) => sum + encryptedSizeForPlain(plainSize),
      0,
    );
    const throughputMiBs = (totalPlain / 1024 ** 2) / (elapsedMs / 1000);
    t.diagnostic(`upload >2GiB: ${elapsedMs}ms, ${throughputMiBs.toFixed(1)} MiB/s, ${storage.uploadedBytes} B cifrados`);

    assert.equal(result.size, totalPlain);
    assert.equal(result.parts, partPlainSizes.length);
    assert.equal(storage.uploadCalls, partPlainSizes.length);
    assert.equal(storage.uploadedBytes, expectedUploaded, 'bytes enviados devem ser exatamente os cifrados por parte');
    assert.ok(elapsedMs < 180_000, `upload >2 GiB estourou o orçamento de 180s: ${elapsedMs}ms`);

    const node = deps.index.get('/vps/huge.bin');
    assert.ok(node && node.fileId && node.wrappedKey, 'o nó publicado precisa de fileId/wrappedKey');
    assert.equal(node.parts.length, partPlainSizes.length);
    assert.equal(await deps.checkpointStore.load('/vps/huge.bin'), null, 'checkpoint deve ser limpo ao concluir');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retomada com conteúdo alterado rejeita o checkpoint e recomeça com fileId novo', async () => {
  const dir = makeTemp('tv-cli-qa-resume-mismatch-');
  const masterKey = crypto.randomBytes(32);
  const payloadA = crypto.randomBytes(1536 * 1024);
  const payloadB = crypto.randomBytes(1536 * 1024);
  const srcFile = path.join(dir, 'payload.bin');
  const dstFile = path.join(dir, 'restored.bin');
  fs.writeFileSync(srcFile, payloadA);
  try {
    const failing = createFakeStorage(masterKey, { failOnUploadCall: 2 });
    const deps1 = makeDeps(dir, failing, masterKey, 1);
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps1),
      /TRANSIENT_NET/,
    );
    const deltaPort1 = createDeltaCheckpointPort(
      { checkpointDir: path.join(dir, 'checkpoints'), checkpointStore: deps1.checkpointStore },
      { fileId: '', fileKey: null, wrappedKey: null },
    );
    const checkpoint = await deltaPort1.loadCheckpoint('/vps/payload.bin');
    assert.ok(checkpoint && checkpoint.completedParts.length === 1, 'a parte 0 precisa estar no checkpoint');
    const firstFileId = readDeltaCheckpointBase(path.join(dir, 'checkpoints'), '/vps/payload.bin').fileId;

    fs.writeFileSync(srcFile, payloadB);
    const storage = createFakeStorage(masterKey);
    const deps2 = makeDeps(dir, storage, masterKey, 1);
    deps2.index = deps1.index;
    deps2.checkpointStore = deps1.checkpointStore;
    const result = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' },
      deps2,
    );
    assert.equal(result.resumedFrom, 0, 'checkpoint divergente não pode ser reutilizado');
    assert.equal(storage.uploadCalls, 2, 'as duas partes devem ser reenviadas');
    const node = deps2.index.get('/vps/payload.bin');
    assert.ok(node && node.fileId !== firstFileId, 'a retomada divergente exige fileId novo');

    await executeCommand(
      { command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile },
      deps2,
    );
    assert.equal(fs.readFileSync(dstFile).compare(payloadB), 0, 'o download deve ser o conteúdo novo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload que falha no meio não publica índice nem chama backupIndex (rollback)', async () => {
  const dir = makeTemp('tv-cli-qa-rollback-');
  const masterKey = crypto.randomBytes(32);
  const srcFile = path.join(dir, 'payload.bin');
  const payload = crypto.randomBytes(1536 * 1024);
  fs.writeFileSync(srcFile, payload);
  try {
    const storage = createFakeStorage(masterKey, { failOnUploadCall: 2 });
    const deps = makeDeps(dir, storage, masterKey, 1);
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps),
      /TRANSIENT_NET/,
    );
    assert.equal(deps.index.get('/vps/payload.bin'), null, 'nenhum nó pode ser publicado na falha');
    assert.equal(storage.backups.length, 0, 'backupIndex não pode ser chamado na falha');
    const deltaPort = createDeltaCheckpointPort(
      { checkpointDir: path.join(dir, 'checkpoints'), checkpointStore: deps.checkpointStore },
      { fileId: '', fileKey: null, wrappedKey: null },
    );
    const checkpoint = await deltaPort.loadCheckpoint('/vps/payload.bin');
    assert.ok(checkpoint && checkpoint.completedParts.length === 1, 'só a parte concluída fica no checkpoint');
    assert.equal(fs.readFileSync(srcFile).compare(payload), 0, 'a fonte não pode ser alterada');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('uploads concorrentes same-process de arquivos distintos cometem os dois com msgIds únicos', async () => {
  const dir = makeTemp('tv-cli-qa-concurrent-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey, { delayMs: 20 });
  const deps = makeDeps(dir, storage, masterKey, 1);
  const srcA = path.join(dir, 'a.bin');
  const srcB = path.join(dir, 'b.bin');
  fs.writeFileSync(srcA, crypto.randomBytes(300 * 1024));
  fs.writeFileSync(srcB, crypto.randomBytes(300 * 1024));
  try {
    const [resA, resB] = await Promise.all([
      executeCommand({ command: 'upload', localPath: srcA, remotePath: '/vps/a.bin' }, deps),
      executeCommand({ command: 'upload', localPath: srcB, remotePath: '/vps/b.bin' }, deps),
    ]);
    assert.equal(resA.parts, 1);
    assert.equal(resB.parts, 1);
    const nodeA = deps.index.get('/vps/a.bin');
    const nodeB = deps.index.get('/vps/b.bin');
    assert.ok(nodeA && nodeB, 'os dois arquivos precisam estar no índice');
    assert.notEqual(nodeA.parts[0].msgId, nodeB.parts[0].msgId, 'msgIds não podem colidir');
    assert.equal(storage.backups.length, 2, 'cada upload conclui com seu backup de índice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download adulterado rejeita e preserva o destino pré-existente sem resíduo .tmp', async () => {
  const dir = makeTemp('tv-cli-qa-tamper-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey);
  const deps = makeDeps(dir, storage, masterKey, 1);
  const srcFile = path.join(dir, 'payload.bin');
  const dstFile = path.join(dir, 'restored.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(100 * 1024));
  try {
    await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    const node = deps.index.get('/vps/payload.bin');
    const stored = storage.messages.get(node.parts[0].msgId);
    stored[10] ^= 0xff;
    fs.writeFileSync(dstFile, 'sentinel-intocado');
    await assert.rejects(
      () => executeCommand({ command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile }, deps),
    );
    assert.equal(fs.readFileSync(dstFile, 'utf8'), 'sentinel-intocado', 'o destino não pode ser tocado num download adulterado');
    const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], 'nenhum .tmp pode sobrar após a rejeição');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download adulterado 20x: nenhum trial deixa residuo .tmp imediato nem apos settle de 150ms', async () => {
  const sizes = [100 * 1024, 2.5 * 1024 * 1024, 37 * 1024, 1024 * 1024 + 123];
  for (let trial = 0; trial < 20; trial++) {
    const dir = makeTemp(`tv-cli-qa-tamper20-${trial}-`);
    const masterKey = crypto.randomBytes(32);
    const storage = createFakeStorage(masterKey);
    const deps = makeDeps(dir, storage, masterKey, 1);
    const srcFile = path.join(dir, 'payload.bin');
    const dstFile = path.join(dir, 'restored.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(sizes[trial % sizes.length]));
    try {
      await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
      const node = deps.index.get('/vps/payload.bin');
      const partIndex = node.parts.length > 1 ? 1 + (trial % (node.parts.length - 1)) : 0;
      const stored = storage.messages.get(node.parts[partIndex].msgId);
      const mode = trial % 3;
      if (mode === 0) stored[(trial * 997) % stored.length] ^= 0xff;
      else if (mode === 1) stored[stored.length - 1] ^= 0xff;
      else storage.messages.set(node.parts[partIndex].msgId, stored.subarray(0, stored.length - 10));
      fs.writeFileSync(dstFile, 'sentinel-intocado');
      await assert.rejects(
        () => executeCommand({ command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile }, deps),
        undefined,
        `trial ${trial + 1}: download adulterado deve rejeitar`,
      );
      assert.equal(fs.readFileSync(dstFile, 'utf8'), 'sentinel-intocado', `trial ${trial + 1}: destino preservado`);
      const immediate = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
      assert.deepEqual(immediate, [], `trial ${trial + 1}: residuo imediato [${immediate.join(', ')}]`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const settled = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
      assert.deepEqual(settled, [], `trial ${trial + 1}: residuo apos settle 150ms [${settled.join(', ')}]`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('download cifrado sem masterKey rejeita antes de criar o destino', async () => {
  const dir = makeTemp('tv-cli-qa-nokey-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey);
  const deps = makeDeps(dir, storage, masterKey, 1);
  const srcFile = path.join(dir, 'payload.bin');
  const dstFile = path.join(dir, 'restored.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(64 * 1024));
  try {
    await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    await assert.rejects(
      () => executeCommand(
        { command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile },
        { ...deps, masterKey: null },
      ),
      /MASTER_KEY|masterKey/,
    );
    assert.equal(fs.existsSync(dstFile), false, 'o destino não pode ser criado sem a chave');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download lê cada parte por inteiro em ordem e restaura o plaintext idêntico', async () => {
  const dir = makeTemp('tv-cli-qa-ranges-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey);
  const deps = makeDeps(dir, storage, masterKey, 1);
  const srcFile = path.join(dir, 'payload.bin');
  const dstFile = path.join(dir, 'restored.bin');
  const payload = crypto.randomBytes(2560 * 1024);
  fs.writeFileSync(srcFile, payload);
  try {
    await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    const node = deps.index.get('/vps/payload.bin');
    assert.equal(node.parts.length, 3);
    storage.readRangeCalls.length = 0;
    await executeCommand(
      { command: 'download', remotePath: '/vps/payload.bin', localPath: dstFile },
      deps,
    );
    assert.deepEqual(storage.readRangeCalls.map((call) => call.partIndex), [0, 1, 2]);
    for (const [index, call] of storage.readRangeCalls.entries()) {
      assert.equal(call.start, 0);
      // Semântica do contrato: IndexPart.size é o tamanho plaintext; readRange
      // recebe offsets plaintext (o storage traduz para blocos cifrados).
      assert.equal(call.end, node.parts[index].size - 1);
      assert.ok(node.parts[index].encSize > node.parts[index].size, 'parte cifrada é maior que a plaintext');
    }
    assert.equal(fs.readFileSync(dstFile).compare(payload), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bench-lite: upload sintético de 16 MiB registra duração e vazão sob orçamento', async (t) => {
  const dir = makeTemp('tv-cli-qa-bench-');
  const masterKey = crypto.randomBytes(32);
  const storage = createFakeStorage(masterKey, { discard: true });
  const deps = makeDeps(dir, storage, masterKey, 64);
  const srcFile = path.join(dir, 'bench.bin');
  const payload = crypto.randomBytes(16 * 1024 ** 2);
  fs.writeFileSync(srcFile, payload);
  try {
    const startedAt = Date.now();
    const result = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/bench.bin' },
      deps,
    );
    const elapsedMs = Date.now() - startedAt;
    const throughputMiBs = 16 / (elapsedMs / 1000);
    t.diagnostic(`bench-lite upload 16MiB: ${elapsedMs}ms, ${throughputMiBs.toFixed(1)} MiB/s`);
    assert.equal(result.parts, 1);
    assert.ok(elapsedMs < 30_000, `bench-lite estourou 30s: ${elapsedMs}ms`);
    assert.ok(throughputMiBs > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
