'use strict';
// Caça a bugs (09/12): upload multipart sintético de 3 partes com a parte 2
// adulterada entre o envio e o commit no índice. Fakes em memória + TEMP,
// sem rede, sem perfil real, sem Telegram.
//
// Defeito provado pelo primeiro teste (vermelho): corrupção em trânsito da
// parte 2 não gera erro tipado e o arquivo é comitado no índice como
// completo (3 partes), incluindo a parte corrompida. A correção é de
// produção (verificação pós-envio antes de persistir/commitar) e está fora
// desta onda; ver relatório ao Maestro.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE } = require('../src/crypto');
const { executeCommand } = require('../scripts/televault-cli');

function makeStorage(mode) {
  let nextMsgId = 1000;
  const messages = new Map();
  const storage = {
    messages,
    sentNames: [],
    peer: null,
    client: null,
    async ensureChannel() {
      return { id: '1', hash: '2', title: 'TeleVault', created: false };
    },
    async uploadFile(localPath, fileName) {
      storage.sentNames.push(fileName);
      if (mode === 'throw-part2' && fileName.endsWith('.part2')) throw new Error('TRANSIENT_NET part2');
      const data = fs.readFileSync(localPath);
      if (mode === 'corrupt-part2' && fileName.endsWith('.part2') && data.length > 20) data[10] ^= 0xff;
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
    async deleteMessages() {},
    async backupIndex() {
      return 9000;
    },
  };
  return storage;
}

function makeFixture(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-hunt-multi-'));
  const masterKey = crypto.randomBytes(32);
  const storage = makeStorage(mode);
  const deps = {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    probeLocalSafety: async () => 'safe-local',
    masterKey,
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
  };
  const srcFile = path.join(dir, 'payload.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(2.5 * 1024 * 1024));
  return { dir, storage, deps, srcFile };
}

function tmpResidue(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith('.tmp'));
}

test('upload com a parte 2 corrompida em transito falha tipado e nao comita o arquivo completo no indice', async () => {
  const { dir, deps, srcFile } = makeFixture('corrupt-part2');
  try {
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/multi.bin' }, deps),
      /integridade|verific|corrupt|digest/i,
      'corrupcao da parte 2 entre envio e commit deve rejeitar com erro tipado nomeado',
    );
    assert.equal(deps.index.get('/vps/multi.bin'), null, 'nenhuma parte boa pode ser comitada no indice como arquivo completo');
    assert.deepEqual(tmpResidue(dir), [], 'nenhum .tmp pode sobrar em TEMP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload com sender lancando na parte 2 rejeita nomeado, nao comita no indice e nao deixa residuo', async () => {
  const { dir, deps, srcFile } = makeFixture('throw-part2');
  try {
    await assert.rejects(
      () => executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/multi.bin' }, deps),
      /TRANSIENT_NET part2/,
    );
    assert.equal(deps.index.get('/vps/multi.bin'), null, 'falha no envio nao pode comitar o arquivo no indice');
    assert.deepEqual(tmpResidue(dir), [], 'nenhum .tmp pode sobrar em TEMP apos a falha');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download multipart com a parte 2 adulterada rejeita no VERIFY, preserva o destino e nao deixa residuo', async () => {
  const { dir, storage, deps, srcFile } = makeFixture('clean');
  const dstFile = path.join(dir, 'restored.bin');
  try {
    await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/multi.bin' }, deps);
    const node = deps.index.get('/vps/multi.bin');
    assert.ok(node && node.parts.length === 3, 'fixture precisa ter 3 partes');
    const stored = storage.messages.get(node.parts[1].msgId);
    stored[10] ^= 0xff;
    fs.writeFileSync(dstFile, 'sentinel-intocado');
    await assert.rejects(
      () => executeCommand({ command: 'download', remotePath: '/vps/multi.bin', localPath: dstFile }, deps),
    );
    assert.equal(fs.readFileSync(dstFile, 'utf8'), 'sentinel-intocado', 'o destino nao pode ser tocado');
    assert.deepEqual(tmpResidue(dir), [], 'nenhum .tmp imediato apos a rejeicao');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(tmpResidue(dir), [], 'nenhum .tmp apos settle de 150ms');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
