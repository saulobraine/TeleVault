'use strict';
// Fase 4, H5: em sendPartsSequentially, falha de store.save() após uma parte
// enviada ao Telegram era só log — o PUT seguia, a parte ficava sem
// testemunha no checkpoint e o retry reenviava do zero (duplicação/órfãs).
// Correção mínima dentro do escopo put-upload: a falha de persistência
// propaga e interrompe o envio naquela parte (erro não-cancel está fora do
// contrato de handlePutFailure, que preserva checkpoint — aqui não há
// checkpoint novo a preservar; o próximo PUT recomeça limpo). Sem tocar
// put-receive/pool.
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

function createFakeStorage() {
  let nextMsgId = 1;
  const messages = new Map();
  const uploadedNames = [];
  return {
    messages,
    uploadedNames,
    async uploadFile(localPath, displayName, _caption, onProgress, _ref, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) {
        throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      }
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      const msgId = nextMsgId++;
      messages.set(msgId, data);
      uploadedNames.push(displayName || '');
      return { msgId, size: data.length };
    },
    async deleteMessages(ids) {
      for (const id of ids) messages.delete(id);
    },
  };
}

function httpRequest(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: 'Bearer tok' };
    if (body !== undefined) headers['Content-Length'] = body.length;
    const req = http.request(
      { hostname: '127.0.0.1', port, path: route, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test('H5: save do checkpoint falhando interrompe o PUT na parte enviada, sem seguir nem commitar', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-p0h5-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x5a);
  const tmpDir = path.join(dir, 'tmp');
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512); // 3 partes de 1MiB
  const reqPath = '/h5-save-falha.bin';

  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir,
    token: 'tok',
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  // Torna o diretório de checkpoints read-only (arquivo, não diretório) após
  // o servidor subir: o primeiro save cria o dir; o mkdir/write do save real
  // falha. Simulação mais direta: aponta checkpointDir p/ caminho sob arquivo.
  const blockFile = path.join(dir, 'bloqueio');
  fs.writeFileSync(blockFile, 'x');

  // Patch cirúrgico no store via prototype: save sempre lança ENOSPC simulado.
  const origSave = UploadCheckpointStore.prototype.save;
  let saveAttempts = 0;
  UploadCheckpointStore.prototype.save = async function () {
    saveAttempts++;
    throw Object.assign(new Error('ENOSPC: disco cheio (simulado)'), { code: 'ENOSPC' });
  };
  t.after(() => { UploadCheckpointStore.prototype.save = origSave; });

  const res = await httpRequest(port, 'PUT', reqPath, payload);

  assert.equal(res.status, 500, 'PUT deve falhar alto quando nao persiste a testemunha da parte');
  assert.equal(idx.get(reqPath), null, 'indice nao pode commitar');
  assert.equal(saveAttempts, 1, 'deve parar no primeiro save falho, sem seguir para as proximas partes');
  assert.ok(storage.uploadedNames.length <= 1, `no maximo 1 parte enviada; enviadas=${storage.uploadedNames.length} ${JSON.stringify(storage.uploadedNames)}`);

  // Restore: o próximo PUT (disco de volta) recomeça limpo e conclui.
  UploadCheckpointStore.prototype.save = origSave;
  storage.uploadedNames.length = 0;
  const retry = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(retry.status, 201);
  assert.equal(storage.uploadedNames.length, 3);
  assert.equal(idx.get(reqPath).parts.length, 3);
});
