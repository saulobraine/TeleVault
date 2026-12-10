'use strict';
// Caça a bugs (lote 3, 09/12): retomada após falha de VERIFY de integridade.
// Parte 2 corrompida em trânsito entre o envio e a verificação/read-back:
// o checkpoint delta não pode reutilizar o msgId/digest da parte corrompida;
// o retry reenvia a parte limpa e só então comita no índice. Fakes + TEMP,
// sem rede, sem perfil real, sem Telegram. Nenhuma produção editada nesta onda.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE } = require('../src/crypto');
const { executeCommand, createDeltaCheckpointPort } = require('../scripts/televault-cli');

function makeFixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-hunt-resume-'));
  const masterKey = crypto.randomBytes(32);
  const messages = new Map();
  const deleted = [];
  const sentNames = [];
  let nextMsgId = 1000;
  let corruptionsLeft = options.corruptPart2Times ?? 1;
  const storage = {
    messages,
    deleted,
    sentNames,
    peer: null,
    client: null,
    async ensureChannel() {
      return { id: '1', hash: '2', title: 'TeleVault', created: false };
    },
    async uploadFile(localPath, fileName) {
      sentNames.push(fileName);
      const data = fs.readFileSync(localPath);
      if (corruptionsLeft > 0 && fileName.endsWith('.part2') && data.length > 20) {
        data[10] ^= 0xff;
        corruptionsLeft--;
      }
      const msgId = ++nextMsgId;
      messages.set(msgId, data);
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      const raw = messages.get(part.msgId);
      assert.ok(raw && Buffer.isBuffer(raw), 'mensagem nao encontrada no fake');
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
    async deleteMessages(messageIds) {
      deleted.push(...messageIds);
      if (options.deleteFails) throw new Error('DELETE_INDISPONIVEL');
      for (const msgId of messageIds) messages.delete(msgId);
    },
    async backupIndex() {
      return 9000;
    },
  };
  const checkpointDir = path.join(dir, 'checkpoints');
  const deps = {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(checkpointDir),
    probeLocalSafety: async () => 'safe-local',
    masterKey,
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
  };
  const srcFile = path.join(dir, 'payload.bin');
  const content = crypto.randomBytes(2.5 * 1024 * 1024);
  fs.writeFileSync(srcFile, content);
  const loadCheckpoint = () => createDeltaCheckpointPort(
    { checkpointDir, checkpointStore: deps.checkpointStore },
    { fileId: '', fileKey: null, wrappedKey: null },
  ).loadCheckpoint('/vps/multi.bin');
  return { dir, storage, deps, srcFile, content, loadCheckpoint };
}

function tmpResidue(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith('.tmp'));
}

test('apos falha de VERIFY na parte 2, o checkpoint nao guarda a parte corrompida e o retry a reenvia limpa antes de comitar', async () => {
  const fx = makeFixture({ corruptPart2Times: 1 });
  try {
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: fx.srcFile, remotePath: '/vps/multi.bin' }, fx.deps),
      (error) => error.code === 'integrity-verification-failed',
      'a falha de integridade deve ser tipada e nomeada',
    );
    assert.equal(fx.deps.index.get('/vps/multi.bin'), null, 'nada e comitado apos a falha');
    assert.deepEqual(fx.storage.sentNames, ['multi.bin.part1', 'multi.bin.part2'], 'a parte 3 nem chega a ser enviada');

    const checkpoint = await fx.loadCheckpoint();
    assert.ok(checkpoint, 'o checkpoint das partes boas deve persistir para retomada');
    assert.deepEqual(
      checkpoint.completedParts.map((part) => part.partIndex),
      [0],
      'o checkpoint guarda so a parte 1: nem msgId nem digest da parte 2 corrompida',
    );
    assert.equal(checkpoint.completedParts[0].msgId, 1001);
    assert.deepEqual(fx.storage.deleted, [1002], 'a parte corrompida e apagada best-effort no storage');
    assert.equal(fx.storage.messages.has(1002), false);
    assert.deepEqual(tmpResidue(fx.dir), [], 'nenhum .tmp apos a falha de VERIFY');

    fx.storage.sentNames.length = 0;
    const result = await executeCommand(
      { command: 'upload', localPath: fx.srcFile, remotePath: '/vps/multi.bin' },
      fx.deps,
    );
    assert.deepEqual(fx.storage.sentNames, ['multi.bin.part2', 'multi.bin.part3'], 'o retry reenvia so o que falta');
    assert.equal(result.resumedFrom, 1);
    const node = fx.deps.index.get('/vps/multi.bin');
    assert.ok(node && node.parts.length === 3, 'so entao o arquivo e comitado completo');
    assert.equal(node.parts[0].msgId, 1001, 'a parte 1 retomada preserva o msgId original');
    assert.ok(!node.parts.some((part) => part.msgId === 1002), 'o msgId corrompido nao e reutilizado');
    assert.equal(await fx.loadCheckpoint(), null, 'checkpoint limpo apos o commit');

    const dstFile = path.join(fx.dir, 'restored.bin');
    await executeCommand(
      { command: 'download', remotePath: '/vps/multi.bin', localPath: dstFile },
      fx.deps,
    );
    assert.ok(fs.readFileSync(dstFile).equals(fx.content), 'o download do arquivo retomado e identico ao original');
    assert.deepEqual(tmpResidue(fx.dir), [], 'nenhum .tmp apos retomada e download');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('VERIFY falhando de novo no retry mantem o checkpoint so com a parte boa ate a parte limpa passar', async () => {
  const fx = makeFixture({ corruptPart2Times: 2 });
  try {
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: fx.srcFile, remotePath: '/vps/multi.bin' }, fx.deps),
      (error) => error.code === 'integrity-verification-failed',
    );
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: fx.srcFile, remotePath: '/vps/multi.bin' }, fx.deps),
      (error) => error.code === 'integrity-verification-failed',
    );
    assert.equal(fx.deps.index.get('/vps/multi.bin'), null, 'duas falhas de VERIFY seguem sem commit');
    const checkpoint = await fx.loadCheckpoint();
    assert.deepEqual(
      checkpoint && checkpoint.completedParts.map((part) => part.partIndex),
      [0],
      'o checkpoint segue so com a parte 1 apos o segundo VERIFY falho',
    );

    const result = await executeCommand(
      { command: 'upload', localPath: fx.srcFile, remotePath: '/vps/multi.bin' },
      fx.deps,
    );
    assert.equal(result.parts, 3);
    const node = fx.deps.index.get('/vps/multi.bin');
    assert.ok(node && node.parts.length === 3);
    assert.ok(!node.parts.some((part) => fx.storage.deleted.includes(part.msgId)), 'nenhum msgId apagado por corrupcao entra no arquivo final');
    assert.deepEqual(tmpResidue(fx.dir), []);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('falha ao apagar a parte corrompida nao mascara o erro tipado nem contamina o checkpoint', async () => {
  const fx = makeFixture({ corruptPart2Times: 1, deleteFails: true });
  try {
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: fx.srcFile, remotePath: '/vps/multi.bin' }, fx.deps),
      (error) => error.code === 'integrity-verification-failed',
      'o erro visivel segue sendo o de integridade, nao o do delete',
    );
    const checkpoint = await fx.loadCheckpoint();
    assert.deepEqual(
      checkpoint && checkpoint.completedParts.map((part) => part.partIndex),
      [0],
      'mesmo sem apagar no remoto, o msgId corrompido nao entra no checkpoint',
    );
    assert.equal(fx.deps.index.get('/vps/multi.bin'), null);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});
