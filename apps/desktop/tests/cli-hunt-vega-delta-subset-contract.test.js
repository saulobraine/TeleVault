'use strict';
// H5 (crosscheck Onyx) — CONTRATO de resume, não defeito: completedPartsMatch-
// Plans valida cada parte PRESENTE (range/duplicata/msgId/size) e aceita
// subconjunto porque ausência = "não feita ainda" (o run envia as faltantes).
// Delta rasgado nunca vira subconjunto fantasma aceito como completo:
// append parcial é descartado por parseDeltaLines (cli-delta.ts) e base
// ilegível/truncada cai para legacy/vazio com reenvio total — provado aqui
// com a base compactada cortada no meio após crash simulado no 1o run.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { decryptBlock, ENC_BLOCK_SIZE } = require('../src/crypto');
const { executeCommand, readDeltaCheckpointBase } = require('../scripts/televault-cli');

function makeStorage() {
  let nextMsgId = 1000;
  const messages = new Map();
  const uploads = [];
  return {
    messages,
    uploads,
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile(localPath) {
      const msgId = ++nextMsgId;
      const data = fs.readFileSync(localPath);
      messages.set(msgId, data);
      uploads.push({ msgId, size: data.length });
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      const raw = messages.get(part.msgId);
      assert.ok(raw && Buffer.isBuffer(raw), `mensagem ${part.msgId} ausente`);
      if (!cryptoCtx) { yield raw.subarray(start, end + 1); return; }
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
    async backupIndex() { return 9001; },
  };
}

test('H5: delta rasgado no meio — validas sobrevivem, rasgada reenviada, conclusao completa', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-delta-torn-'));
  const masterKey = crypto.randomBytes(32);
  const storage = makeStorage();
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
  const payload = crypto.randomBytes(3 * 1024 * 1024 + 12345); // 4 partes
  fs.writeFileSync(srcFile, payload);
  try {
    // Primeiro run: crash simulado na 3a parte SEM flag retryable
    // (fail-fast do entrypoint, contrato H4) — deltas das anteriores ficam.
    const realStorage = storage;
    let appends = 0;
    const originalUpload = realStorage.uploadFile.bind(realStorage);
    realStorage.uploadFile = async (localPath) => {
      appends++;
      if (appends === 3) throw Object.assign(new Error('crash simulado'), { code: 'ECONNRESET' });
      return originalUpload(localPath);
    };
    await assert.rejects(() =>
      executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/p.bin' }, deps));

    // Rasga a base compactada no meio (escrita atômica interrompida por
    // crash): a base vira ilegível. Contrato: ilegível != subconjunto —
    // a retomada descarta e reenvia, nunca aceita fantasma como completo.
    const ckDir = path.join(dir, 'checkpoints');
    const baseFile = fs.readdirSync(ckDir).find((n) => n.endsWith('.base.json'));
    assert.ok(baseFile, 'base compactada deve existir após o 1o run (compactação imediata)');
    const basePath = path.join(ckDir, baseFile);
    const rawBase = fs.readFileSync(basePath, 'utf8');
    fs.writeFileSync(basePath, rawBase.slice(0, Math.floor(rawBase.length / 2)));

    // Segundo run: base ilegível é descartada; conclui reenviando tudo.
    realStorage.uploadFile = originalUpload;
    const before = storage.uploads.length;
    const result = await executeCommand(
      { command: 'upload', localPath: srcFile, remotePath: '/vps/p.bin' }, deps);
    assert.ok(result, 'segundo run deve concluir');
    const node = deps.index.get('/vps/p.bin');
    assert.equal(node.size, payload.length);
    assert.equal(node.parts.length, 4);
    assert.ok(storage.uploads.length > before, 'partes da base ilegível foram reenviadas');

    // A base pós-conclusão não pode ser o subconjunto rasgado como completo:
    // os arquivos de checkpoint somem no finish; o índice é a verdade final.
    const residue = fs.readdirSync(ckDir).filter((n) => n.includes('p.bin'));
    assert.deepEqual(residue, [], 'checkpoint limpo após conclusão');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
