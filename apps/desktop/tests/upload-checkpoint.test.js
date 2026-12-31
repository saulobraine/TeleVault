'use strict';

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
const {
  wrapFileKey,
  unwrapFileKey,
  generateFileKey,
  decryptBlock,
  ENC_BLOCK_SIZE,
} = require('../src/crypto');

// Molde da familia de endurecimento de termino (3ca0368/8153c6e/3d19f33/
// 6cd9cd5): rm recursivo no Windows pode pegar escrita assentando pos-teste
// (ENOTEMPTY/EBUSY/EPERM) sob carga. Max 3 tentativas, backoff 50/100ms,
// erro final propaga. So cleanups recursivos de diretorio usam este helper.
async function rmWithRetry(dir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function createFakeStorage() {
  let nextMsgId = 1;
  const messages = new Map();
  const deletedIds = [];
  const uploadedNames = [];

  return {
    messages,
    deletedIds,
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
      for (const id of ids) {
        deletedIds.push(id);
        messages.delete(id);
      }
    },
    async *readRange(part, start, end, cryptoCtx) {
      const buf = messages.get(part.msgId);
      if (!buf) throw new Error(`Missing part msgId=${part.msgId}`);
      if (!cryptoCtx) {
        yield buf.subarray(start, end + 1);
        return;
      }
      const { fileKey, fileId, partIndex } = cryptoCtx;
      const chunks = [];
      let off = 0;
      let blockIndex = 0;
      while (off < buf.length) {
        const take = Math.min(ENC_BLOCK_SIZE, buf.length - off);
        const plain = decryptBlock(fileKey, buf.subarray(off, off + take), {
          fileId,
          partIndex,
          blockIndex,
        });
        chunks.push(plain);
        off += take;
        blockIndex++;
      }
      const fullPlain = Buffer.concat(chunks);
      yield fullPlain.subarray(start, end + 1);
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

test('UploadCheckpointStore persiste atomicamente em <dir>/<sha256(reqPath)>.json sem vazar fileKey em claro', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-unit-'));
  t.after(async () => { await rmWithRetry(dir); });

  const checkpointDir = path.join(dir, 'checkpoints');
  const store = new UploadCheckpointStore(checkpointDir);
  const masterKey = Buffer.alloc(32, 0x42);
  const fileKey = generateFileKey();
  const fileId = crypto.randomUUID();
  const wrappedKey = wrapFileKey(masterKey, fileKey, fileId);
  const reqPath = '/pasta/video grande.mp4';

  const expectedName = `${crypto.createHash('sha256').update(reqPath, 'utf8').digest('hex')}.json`;
  assert.equal(store.filePathFor(reqPath), path.join(checkpointDir, expectedName));

  await store.save({
    v: 1,
    reqPath,
    totalPlain: 10_000_000,
    partSizeMib: 1,
    contentSha256: 'ab'.repeat(32),
    fileId,
    wrappedKey,
    ref: { type: 'channel', id: '999', hash: '111' },
    parts: [{ partIndex: 0, msgId: 101, plainSize: 1048576, encSize: 1048604 }],
    pendingPublication: { partIndex: 1, ownerId: 'bot-2' },
  });

  const entries = await fsp.readdir(checkpointDir);
  assert.deepEqual(entries, [expectedName], 'nao deve sobrar arquivo .tmp apos escrita atomica');

  const rawJson = await fsp.readFile(store.filePathFor(reqPath), 'utf8');
  assert.equal(rawJson.includes(fileKey.toString('hex')), false, 'fileKey hex nao pode vazar no disco');
  assert.equal(rawJson.includes(fileKey.toString('base64')), false, 'fileKey base64 nao pode vazar no disco');
  assert.equal(rawJson.includes('"fileKey"'), false, 'campo fileKey nao pode existir no JSON');

  const loaded = await store.load(reqPath);
  assert.ok(loaded);
  assert.equal(loaded.reqPath, reqPath);
  assert.equal(loaded.fileId, fileId);
  assert.equal(loaded.publicationVersion, 0, 'checkpoints created before explicit SendMedia identity remain legacy');
  assert.equal(loaded.parts.length, 1);
  assert.deepEqual(loaded.pendingPublication, { partIndex: 1, ownerId: 'bot-2' });
  const matchTarget = {
    reqPath, totalPlain: 10_000_000, partSizeMib: 1, contentSha256: 'ab'.repeat(32),
    ref: { type: 'channel', id: '999', hash: '111' },
    partsMeta: [{ plainSize: 1048576, encSize: 1048604 }], masterKey,
  };
  assert.ok(store.validateMatch(loaded, matchTarget), 'same peer may resume');
  assert.equal(store.validateMatch(loaded, { ...matchTarget, ref: { type: 'channel', id: '1000', hash: '111' } }), null, 'changed peer must not reuse a publication identity');

  const unwrapped = unwrapFileKey(masterKey, loaded.wrappedKey, loaded.fileId);
  assert.deepEqual(unwrapped, fileKey);

  assert.throws(() => unwrapFileKey(Buffer.alloc(32, 0x99), loaded.wrappedKey, loaded.fileId));

  await store.remove(reqPath);
  assert.equal(await store.load(reqPath), null);
  await store.remove(reqPath); // idempotente
});

test('UploadCheckpointStore coloca em quarentena checkpoint corrompido ou invalido e retorna null', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-corrupt-'));
  t.after(async () => { await rmWithRetry(dir); });

  const logs = [];
  const store = new UploadCheckpointStore(path.join(dir, 'checkpoints'), (line) => logs.push(line));
  const reqPath = '/ambiguous.bin';
  await fsp.mkdir(store.checkpointDir, { recursive: true });
  await fsp.writeFile(store.filePathFor(reqPath), '{not-json', 'utf8');

  const loaded = await store.load(reqPath);
  assert.equal(loaded, null, 'checkpoint corrompido deve retornar null apos quarentena para recomecar limpo');
  assert.equal(fs.existsSync(store.filePathFor(reqPath)), false, 'arquivo original corrompido nao deve permanecer no caminho ativo');
  const entriesAfterJson = await fsp.readdir(store.checkpointDir);
  assert.ok(entriesAfterJson.some((name) => /\.json\.corrupt-/.test(name)), 'arquivo corrompido deve ser movido para .corrupt-<timestamp>');
  assert.ok(logs.some((line) => /\[WARN\]/.test(line) && /quarentena/i.test(line)));

  const invalidSchemaPath = '/invalid-schema.bin';
  await fsp.writeFile(store.filePathFor(invalidSchemaPath), JSON.stringify({ v: 99, foo: 'bar' }), 'utf8');
  assert.equal(await store.load(invalidSchemaPath), null);
  assert.equal(fs.existsSync(store.filePathFor(invalidSchemaPath)), false);

  assert.equal(await store.load('/never-created.bin'), null, 'somente ENOENT representa checkpoint ausente');
});

test('UploadCheckpointStore retoma upload na parte 9/10 apos falha transiente e decifra inteiro via GET', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-resume-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x11);
  const tmpDir = path.join(dir, 'tmp');
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));

  // 9.5 MiB com partSizeMib = 1 -> 10 partes (indices 0..9)
  const payload = crypto.randomBytes(9 * 1024 * 1024 + 512 * 1024);
  const reqPath = '/filme.bin';

  let failPart9 = true;
  const origUpload = storage.uploadFile.bind(storage);
  storage.uploadFile = async (...args) => {
    const displayName = args[1] || '';
    if (failPart9 && displayName.endsWith('.p9.bin')) {
      throw Object.assign(new Error('FLOOD_WAIT_15'), { code: 'ETIMEDOUT' });
    }
    return origUpload(...args);
  };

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

  // Tentativa 1: sobe partes 0..8, falha na 9
  const firstAttempt = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(firstAttempt.status, 500);
  assert.equal(idx.get(reqPath), null, 'indice nao pode commitar em falha');
  assert.equal(storage.deletedIds.length, 0, 'partes 0..8 devem ser preservadas no Telegram');
  assert.equal(storage.messages.size, 9);

  const savedCp = await checkpointStore.load(reqPath);
  assert.ok(savedCp, 'checkpoint deve existir apos falha transiente');
  assert.equal(savedCp.parts.length, 9, 'checkpoint deve guardar as 9 partes enviadas');
  assert.equal(savedCp.totalPlain, payload.length);
  assert.equal(savedCp.partSizeMib, 1);

  // Tentativa 2: mesma carga, agora parte 9 passa -> só deve enviar 1 parte (.p9.bin)
  failPart9 = false;
  storage.uploadedNames.length = 0;

  const secondAttempt = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(secondAttempt.status, 201);
  assert.equal(storage.uploadedNames.length, 1, 'deve retomar direto na parte 9/10 sem reenviar 0..8');
  assert.match(storage.uploadedNames[0], /\.p9\.bin$/);
  assert.equal(await checkpointStore.load(reqPath), null, 'checkpoint deve ser removido ao concluir');

  const node = idx.get(reqPath);
  assert.ok(node);
  assert.equal(node.parts.length, 10);

  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, payload), 0, 'arquivo inteiro decifrado deve bater byte a byte');
});

test('UploadCheckpointStore retoma da ultima parte confirmada apos reiniciar o DriveServer', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-restart-'));
  t.after(async () => { await rmWithRetry(dir); });

  const indexPath = path.join(dir, 'indice.json');
  const idx = new IndexStore(indexPath);
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x12);
  const tmpDir = path.join(dir, 'tmp');
  const reqPath = '/backup-grande.bin';
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512);
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));

  let failPart2 = true;
  const origUpload = storage.uploadFile.bind(storage);
  storage.uploadFile = async (...args) => {
    if (failPart2 && (args[1] || '').endsWith('.p2.bin')) {
      throw Object.assign(new Error('FALHA_TRANSITORIA'), { code: 'ETIMEDOUT' });
    }
    return origUpload(...args);
  };

  let server = new DriveServer({
    index: idx,
    storage,
    tmpDir,
    token: 'tok',
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
  });
  let port = await server.start(0);
  t.after(async () => { await server.close(); });

  const firstAttempt = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(firstAttempt.status, 500);
  assert.equal((await checkpointStore.load(reqPath)).parts.length, 2);
  assert.equal(storage.messages.size, 2);

  await server.close();
  const restartedIndex = new IndexStore(indexPath);
  restartedIndex.load();
  const restartedCheckpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  assert.equal((await restartedCheckpointStore.load(reqPath)).parts.length, 2);
  failPart2 = false;
  storage.uploadedNames.length = 0;

  server = new DriveServer({
    index: restartedIndex,
    storage,
    tmpDir,
    token: 'tok',
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
  });
  port = await server.start(0);

  const resumedAttempt = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(resumedAttempt.status, 201);
  assert.equal(storage.uploadedNames.length, 1, 'deve reenviar apenas a parte 2 apos reiniciar');
  assert.match(storage.uploadedNames[0], /\.p2\.bin$/);
  assert.equal(await restartedCheckpointStore.load(reqPath), null);

  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, payload), 0);
});

// Decisao do usuario (auditoria 2026-12): cancelamento NAO apaga partes ja
// enviadas nem descarta o checkpoint — a retentativa retoma da proxima parte.
test('UploadCheckpointStore preserva partes e checkpoint no cancelamento explicito (ECONNABORTED)', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-cancel-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x22);
  const tmpDir = path.join(dir, 'tmp');
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  const payload = crypto.randomBytes(3 * 1024 * 1024 + 128);
  const reqPath = '/cancelado.bin';

  let failOnPart2 = true;
  let blockPart2 = false;
  let part2StartedResolve;
  let part2GateResolve;
  const origUpload = storage.uploadFile.bind(storage);
  storage.uploadFile = async (...args) => {
    const displayName = args[1] || '';
    if (failOnPart2 && displayName.endsWith('.p2.bin')) {
      throw new Error('ECONNRESET');
    }
    if (blockPart2 && displayName.endsWith('.p2.bin')) {
      part2StartedResolve();
      await new Promise((r) => { part2GateResolve = r; });
      const isCancelled = args[5];
      if (isCancelled && isCancelled()) {
        throw Object.assign(new Error('Envio cancelado'), { code: 'ECONNABORTED' });
      }
    }
    return origUpload(...args);
  };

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

  // Falha transiente na parte 2 -> checkpoint com partes 0..1 preservado
  const res1 = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(res1.status, 500);
  assert.equal(storage.messages.size, 2);
  assert.equal((await checkpointStore.load(reqPath)).parts.length, 2);

  // Retomada seguida de cancelamento explicito via cancelTransfer
  failOnPart2 = false;
  blockPart2 = true;
  const part2Started = new Promise((r) => { part2StartedResolve = r; });

  const reqPromise = new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': payload.length },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', (err) => resolve({ err }));
    req.end(payload);
  });

  const deletedIds = [];
  const origDelete = storage.deleteMessages.bind(storage);
  storage.deleteMessages = async (ids, ref) => {
    deletedIds.push(...ids);
    return origDelete(ids, ref);
  };

  await part2Started;
  const [activeId] = [...srv.active.keys()];
  assert.ok(activeId);
  assert.equal(srv.cancelTransfer(activeId), true);
  part2GateResolve();
  await reqPromise;
  // O cancelamento retorna depois de o handlePut drenar o checkpoint/fila.
  for (let i = 0; i < 40 && srv.active.size > 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }

  assert.deepEqual(deletedIds, [], 'partes ja enviadas nao sao apagadas no cancelamento');
  assert.equal(storage.messages.size, 2, 'as 2 partes ja aceitas pelo Telegram continuam la');
  const kept = await checkpointStore.load(reqPath);
  assert.ok(kept, 'checkpoint preservado no cancelamento');
  assert.equal(kept.parts.length, 2, 'checkpoint mantem as 2 partes ja enviadas para retomar da 3a');
  assert.equal(idx.get(reqPath), null, 'nada foi commitado');
});

test('UploadCheckpointStore invalida checkpoint e limpa partes antigas quando arquivo local muda', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-changed-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x33);
  const tmpDir = path.join(dir, 'tmp');
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  const reqPath = '/mutavel.bin';

  const v1 = crypto.randomBytes(2 * 1024 * 1024 + 512);
  const v2 = crypto.randomBytes(2 * 1024 * 1024 + 512); // mesmo tamanho, conteudo diferente

  let failPart2 = true;
  const origUpload = storage.uploadFile.bind(storage);
  storage.uploadFile = async (...args) => {
    const displayName = args[1] || '';
    if (failPart2 && displayName.endsWith('.p2.bin')) {
      throw new Error('NETWORK_DOWN');
    }
    return origUpload(...args);
  };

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

  const res1 = await httpRequest(port, 'PUT', reqPath, v1);
  assert.equal(res1.status, 500);
  const cp1 = await checkpointStore.load(reqPath);
  assert.equal(cp1.parts.length, 2);
  const oldMsgIds = cp1.parts.map((p) => p.msgId);

  // Arquivo mudou (contentSha256 diferente)
  failPart2 = false;
  storage.uploadedNames.length = 0;
  const res2 = await httpRequest(port, 'PUT', reqPath, v2);
  assert.equal(res2.status, 201);

  for (const oldId of oldMsgIds) {
    assert.ok(storage.deletedIds.includes(oldId), `parte antiga ${oldId} deveria ter sido removida`);
  }
  assert.equal(storage.uploadedNames.length, 3, 'deve reenviar todas as 3 partes do novo arquivo');
  assert.equal(await checkpointStore.load(reqPath), null);

  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, v2), 0);
});

test('UploadCheckpointStore preserva checkpoint em bloqueio de cofre e retoma apos desbloqueio', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-lock-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x55);
  let activeMasterKey = masterKey;
  let epoch = 1;
  const tmpDir = path.join(dir, 'tmp');
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512);
  const reqPath = '/cofre.bin';

  const origUpload = storage.uploadFile.bind(storage);
  storage.uploadFile = async (...args) => {
    const res = await origUpload(...args);
    if ((args[1] || '').endsWith('.p1.bin') && activeMasterKey) {
      // Simula bloqueio do cofre logo apos subir parte 1
      activeMasterKey = null;
      epoch += 1;
    }
    return res;
  };

  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir,
    token: 'tok',
    getMasterKey: () => activeMasterKey,
    getVaultEpoch: () => epoch,
    getPartSizeMib: () => 1,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  const lockedRes = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(lockedRes.status, 423);
  assert.equal(storage.deletedIds.length, 0, 'bloqueio do cofre nao pode apagar partes ja enviadas');
  assert.equal((await checkpointStore.load(reqPath)).parts.length, 2);

  // Desbloqueia cofre e retoma -> falta apenas parte 2
  activeMasterKey = masterKey;
  storage.uploadedNames.length = 0;
  const resumedRes = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(resumedRes.status, 201);
  assert.equal(storage.uploadedNames.length, 1);
  assert.match(storage.uploadedNames[0], /\.p2\.bin$/);
  assert.equal(await checkpointStore.load(reqPath), null);

  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, payload), 0);
});

test('UploadCheckpointStore invalida checkpoint quando partSizeMib, totalPlain ou masterKey mudam', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-meta-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  let masterKey = Buffer.alloc(32, 0x66);
  let partSizeMib = 1;
  const tmpDir = path.join(dir, 'tmp');
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  const reqPath = '/reconfig.bin';
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512);

  let failPart2 = true;
  const origUpload = storage.uploadFile.bind(storage);
  storage.uploadFile = async (...args) => {
    if (failPart2 && (args[1] || '').endsWith('.p2.bin')) {
      throw new Error('TRANSIENT_ERR');
    }
    return origUpload(...args);
  };

  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir,
    token: 'tok',
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => partSizeMib,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  // 1) partSizeMib muda: 1 -> 2
  assert.equal((await httpRequest(port, 'PUT', reqPath, payload)).status, 500);
  const cpSize = await checkpointStore.load(reqPath);
  assert.equal(cpSize.parts.length, 2);

  partSizeMib = 2;
  storage.uploadedNames.length = 0;
  // Com partSizeMib=2, payload de 2 MiB + 512 B vira 2 partes (p0, p1) -> nao atinge p2
  assert.equal((await httpRequest(port, 'PUT', reqPath, payload)).status, 201);
  assert.equal(storage.uploadedNames.length, 2, 'mudanca de partSizeMib deve invalidar checkpoint e reenviar tudo');
  assert.equal(storage.deletedIds.length, 2, 'partes do partSizeMib antigo devem ser removidas');
  assert.equal(await checkpointStore.load(reqPath), null);

  // 2) totalPlain muda + masterKey muda: cria novo checkpoint e invalida ao trocar masterKey
  partSizeMib = 1;
  storage.deletedIds.length = 0;
  assert.equal((await httpRequest(port, 'PUT', reqPath, payload)).status, 500);
  const cpKey = await checkpointStore.load(reqPath);
  assert.equal(cpKey.parts.length, 2);

  failPart2 = false;
  masterKey = Buffer.alloc(32, 0x77);
  storage.uploadedNames.length = 0;
  const shorter = payload.subarray(0, 1024 * 1024 + 256);
  assert.equal((await httpRequest(port, 'PUT', reqPath, shorter)).status, 204);
  assert.equal(storage.uploadedNames.length, 2);
  assert.ok(cpKey.parts.every((p) => storage.deletedIds.includes(p.msgId)));

  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, shorter), 0);
});

test('perda da resposta apos commit preserva partes referenciadas e retry PUT continua idempotente', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-lost-ack-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  const masterKey = Buffer.alloc(32, 0x78);
  const tmpDir = path.join(dir, 'tmp');
  const checkpointStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  const reqPath = '/lost-ack.bin';
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512);
  let clientReq = null;
  let dropFirstResponse = true;
  const srv = new DriveServer({
    index: idx,
    storage,
    tmpDir,
    token: 'tok',
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    onTransferComplete: () => {
      if (!dropFirstResponse) return;
      dropFirstResponse = false;
      clientReq?.destroy(Object.assign(new Error('simulated lost acknowledgement'), { code: 'ECONNRESET' }));
    },
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  const lostAck = await new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': payload.length },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    clientReq = req;
    req.on('error', (err) => resolve({ error: err }));
    req.end(payload);
  });
  assert.ok(lostAck.error, 'cliente deve perder a resposta depois do commit remoto/local');
  await new Promise((resolve) => setImmediate(resolve));

  const committed = idx.get(reqPath);
  assert.ok(committed, 'índice local já deve conter o PUT commitado');
  assert.equal(committed.parts.length, 3);
  assert.ok(committed.parts.every((part) => storage.messages.has(part.msgId)), 'partes commitadas não podem ser apagadas por rollback de transporte');

  const retry = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(retry.status, 204);
  assert.equal(idx.get(reqPath).parts.length, 3);
  // ITEM 2 (Watchtower A2): as 3 partes da versão anterior continuam no
  // Telegram até a publicação do índice; só então são apagadas.
  assert.equal(storage.messages.size, 6, 'retry nao apaga as partes anteriores antes de o indice ser publicado');
  const published = await srv.confirmIndexPublication();
  assert.equal(published, 3, 'publicacao confirmada libera as 3 partes anteriores');
  assert.equal(storage.messages.size, 3, 'apos a publicacao o retry so deixa as mensagens vigentes');
  assert.equal(await checkpointStore.load(reqPath), null);
  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, payload), 0);
});

test('prepareResumeOrCleanStale descarta checkpoint quando msgId retomado nao existe mais no Telegram', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-cp-stale-msgid-'));
  t.after(async () => { await rmWithRetry(dir); });

  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = createFakeStorage();
  let existChecks = 0;
  storage.messagesExist = async (_ref, ids) => {
    existChecks++;
    return ids.map((id) => storage.messages.has(id));
  };

  const masterKey = Buffer.alloc(32, 0x79);
  const tmpDir = path.join(dir, 'tmp');
  const reqPath = '/stale-remote.bin';
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512);

  // First attempt fails on part 2, saving parts 0 and 1 in checkpoint
  let failOnUpload = 2;
  const origUpload = storage.uploadFile;
  storage.uploadFile = async (...args) => {
    if (failOnUpload-- === 0) throw new Error('TRANSIENT_CUT');
    return origUpload(...args);
  };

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

  const first = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(first.status, 500);
  const cpStore = new UploadCheckpointStore(path.join(tmpDir, 'checkpoints'));
  const savedCp = await cpStore.load(reqPath);
  assert.ok(savedCp && savedCp.parts.length === 2, 'checkpoint deveria conter 2 partes');

  // Simulate remote message deletion in Telegram before retry
  storage.messages.delete(savedCp.parts[0].msgId);
  failOnUpload = -1;

  const retry = await httpRequest(port, 'PUT', reqPath, payload);
  assert.equal(retry.status, 201);
  assert.ok(existChecks >= 1, 'messagesExist deve ser consultado antes de confiar no checkpoint');

  const committed = idx.get(reqPath);
  assert.ok(committed);
  assert.equal(committed.parts.length, 3);
  assert.notEqual(committed.parts[0].msgId, savedCp.parts[0].msgId, 'parte ausente deve ser reenviada com novo msgId');

  const downloaded = await httpRequest(port, 'GET', reqPath);
  assert.equal(downloaded.status, 200);
  assert.equal(Buffer.compare(downloaded.body, payload), 0);
});

