'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { Engine } = require('../src/engine');
const { IndexStore } = require('../src/index-store');
const { migrateOrphanVfsCaches } = require('../src/mount');
const { DriveServer } = require('../src/webdav');
const { TelegramStorage } = require('../src/telegram');
const { clampTransfers } = require('../src/tuning');
const { listMissingMedia } = require('../src/sync');
const { mergeIndex } = require('../src/index-store/merge');
const {
  ENC_BLOCK_SIZE, PLAIN_BLOCK_SIZE, encryptedSizeForPlain, encryptBlock,
  wrapFileKey, unwrapFileKey, createKeyCheck, encryptIndexPayload, decryptIndexPayload,
} = require('../src/crypto');

const masterKey = Buffer.alloc(32, 11);
const token = 'webdav-test-token';
const block = PLAIN_BLOCK_SIZE;

class MemoryTelegram {
  messages = new Map();
  nextId = 1;
  latestIndex = null;
  reads = [];

  async uploadFile(localPath, name, caption, onProgress) {
    const msgId = this.nextId++;
    this.messages.set(msgId, { name, caption, bytes: await readFile(localPath) });
    onProgress?.(1);
    return { msgId };
  }

  readRange(...args) {
    return TelegramStorage.prototype.readRange.apply(this, args);
  }

  async _trecho(part, offset, _state, encrypted) {
    assert.equal(encrypted, true);
    assert.equal(offset % ENC_BLOCK_SIZE, 0);
    const message = this.messages.get(part.msgId);
    assert.ok(message, `mensagem ausente: ${part.msgId}`);
    assert.equal(message.bytes.length, part.encSize);
    this.reads.push({ msgId: part.msgId, offset });
    return message.bytes.subarray(offset, offset + ENC_BLOCK_SIZE);
  }

  async deleteMessages(ids) {
    for (const id of ids) this.messages.delete(id);
    if (ids.includes(this.latestIndex)) this.latestIndex = null;
  }

  async backupIndex(json, _tmpDir, key) {
    const msgId = this.nextId++;
    this.messages.set(msgId, { bytes: encryptIndexPayload(key, json) });
    this.latestIndex = msgId;
    return msgId;
  }

  async findLatestIndex(known, key) {
    const msgId = this.latestIndex;
    if (msgId === null) return null;
    if (msgId === known) return { msgId, same: true };
    if (!key) return { msgId, locked: true, rawBuf: this.messages.get(msgId).bytes };
    return { msgId, data: decryptIndexPayload(key, this.messages.get(msgId).bytes) };
  }
}

async function startDrive(t, { getVaultEpoch } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'televault-test-'));
  const index = new IndexStore(path.join(dir, 'index.json'));
  const storage = new MemoryTelegram();
  let key = masterKey;
  const logs = [];
  const drive = new DriveServer({
    index, storage, tmpDir: path.join(dir, 'parts'), token,
    getMasterKey: () => key,
    getVaultEpoch,
    log: (...args) => logs.push(args.join(' ')),
  });
  t.after(async () => {
    await drive.close();
    try {
      await index.saveNow();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const port = await drive.listen(0);
  assert.equal(drive.server.address().address, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  async function request(method, route, { headers, body } = {}) {
    try {
      const response = await fetch(url + route, {
        method, body, headers: { Authorization: `Bearer ${token}`, Connection: 'close', ...headers },
        signal: AbortSignal.timeout(10000),
      });
      return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
    } catch (error) {
      throw new Error(`${method} ${route} falhou. Logs do servidor: ${logs.join('\n')}`, { cause: error });
    }
  }

  return { index, storage, request, url, lock: () => { key = null; } };
}

async function assertRange(request, route, data, range, start, end) {
  const response = await request('GET', route, { headers: { Range: `bytes=${range}` } });
  assert.equal(response.status, 206, range);
  assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${data.length}`);
  assert.equal(response.headers.get('content-length'), String(end - start + 1));
  assert.deepEqual(response.body, data.subarray(start, end + 1), range);
}

test('WebDAV lista, cifra o PUT e serve GET completo e ranges alinhados', async (t) => {
  const { index, storage, request } = await startDrive(t);
  const name = 'Relatório confidencial.txt';
  const route = '/' + encodeURIComponent(name);
  const data = randomBytes(2 * block + 700000);

  const put = await request('PUT', route, { body: data });
  assert.equal(put.status, 201, put.body.toString());
  const node = index.get('/' + name);
  assert.ok(node.fileId);
  assert.ok(node.wrappedKey);
  assert.equal(node.size, data.length);
  assert.equal(node.parts.length, 1);
  assert.equal(storage.messages.size, 1);

  const [part] = node.parts;
  const upload = storage.messages.get(part.msgId);
  assert.match(upload.name, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.p0\.bin$/i);
  assert.equal(upload.caption, '');
  assert.equal(part.encSize, encryptedSizeForPlain(data.length));
  assert.equal(upload.bytes.length, part.encSize);
  assert.equal(upload.bytes.includes(data.subarray(0, 64)), false);

  const listing = await request('PROPFIND', '/', { headers: { Depth: '1' } });
  assert.equal(listing.status, 207);
  assert.match(listing.headers.get('content-type'), /xml/);
  const xml = listing.body.toString();
  assert.ok(xml.includes(`<D:href>${route}</D:href>`), xml);
  assert.ok(xml.includes(`<D:getcontentlength>${data.length}</D:getcontentlength>`), xml);

  const full = await request('GET', route);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), String(data.length));
  assert.deepEqual(full.body, data);
  assert.deepEqual(storage.reads.map(({ offset }) => offset), [0, ENC_BLOCK_SIZE, 2 * ENC_BLOCK_SIZE]);

  const last = data.length - 1;
  for (const [range, start, end, offsets] of [
    ['0-63', 0, 63, [0]],
    [`${block + 7}-${block + 70}`, block + 7, block + 70, [ENC_BLOCK_SIZE]],
    ['-64', last - 63, last, [2 * ENC_BLOCK_SIZE]],
    [`${last - 10}-`, last - 10, last, [2 * ENC_BLOCK_SIZE]],
    [`${block - 11}-${block + 15}`, block - 11, block + 15, [0, ENC_BLOCK_SIZE]],
    [`${2 * block - 5}-${2 * block + 8}`, 2 * block - 5, 2 * block + 8, [ENC_BLOCK_SIZE, 2 * ENC_BLOCK_SIZE]],
  ]) {
    storage.reads.length = 0;
    await assertRange(request, route, data, range, start, end);
    assert.deepEqual(storage.reads.map(({ offset }) => offset), offsets, range);
  }
});

test('WebDAV lê um range que cruza duas partes cifradas', async (t) => {
  const { index, storage, request } = await startDrive(t);
  const route = '/multipart.bin';
  const fileId = 'multipart-fixture';
  const fileKey = randomBytes(32);
  const chunks = [randomBytes(block), randomBytes(91)];
  // As partes são pré-carregadas para exercitar o GET sem um PUT de quase 2 GB.
  const parts = chunks.map((chunk, partIndex) => {
    const bytes = encryptBlock(fileKey, chunk, { fileId, partIndex, blockIndex: 0 });
    const msgId = storage.nextId++;
    storage.messages.set(msgId, { bytes });
    return { msgId, size: chunk.length, encSize: bytes.length };
  });
  const data = Buffer.concat(chunks);
  index.putFile(route, { size: data.length, parts, fileId, wrappedKey: wrapFileKey(masterKey, fileKey, fileId) });
  await assertRange(request, route, data, `${block - 4}-${block + 6}`, block - 4, block + 6);
  assert.deepEqual(storage.reads, parts.map(({ msgId }) => ({ msgId, offset: 0 })));
});

test('WebDAV preserva um arquivo de 0 B sem enviar blocos', async (t) => {
  const { index, storage, request } = await startDrive(t);
  const route = '/empty.bin';
  assert.equal((await request('PUT', route, { body: Buffer.alloc(0) })).status, 201);
  assert.deepEqual(index.get(route).parts, []);
  assert.equal(storage.messages.size, 0);
  const full = await request('GET', route);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-length'), '0');
  assert.equal(full.body.length, 0);
});

test('WebDAV responde 423 ao PUT e ao GET cifrado com o cofre bloqueado', async (t) => {
  const { index, storage, request, lock } = await startDrive(t);
  const body = Buffer.from('arquivo existente');
  assert.equal((await request('PUT', '/existing.txt', { body })).status, 201);
  const uploadedCount = storage.messages.size;
  lock();
  assert.equal((await request('PUT', '/locked.txt', { body })).status, 423);
  assert.equal((await request('GET', '/existing.txt')).status, 423);
  assert.equal(index.get('/locked.txt'), null);
  assert.equal(storage.messages.size, uploadedCount);
  assert.deepEqual(storage.reads, []);
});

// Decisao do usuario (auditoria 2026-12): abortar o PUT NAO apaga as partes
// ja enviadas — elas ficam para a retentativa retomar da proxima parte.
test('WebDAV aborta o PUT durante o envio e preserva a parte ja enviada sem sujar o indice', async (t) => {
  const { index, storage, url } = await startDrive(t);
  const route = '/abortado.bin';
  const body = randomBytes(2 * block); // recebido por inteiro, sobe em 1 parte

  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const uploadFile = storage.uploadFile.bind(storage);
  const deletedIds = [];
  storage.uploadFile = async (...args) => { started.resolve(); await gate.promise; return uploadFile(...args); };
  const deleteMessages = storage.deleteMessages.bind(storage);
  storage.deleteMessages = async (ids, ref) => { deletedIds.push(...ids); return deleteMessages(ids, ref); };

  const u = new URL(url);
  const req = http.request({
    host: u.hostname, port: u.port, path: route, method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Length': body.length },
  });
  req.on('error', () => {}); // o destroy abaixo gera erro no lado do cliente
  req.end(body);

  await started.promise; // o servidor já recebeu tudo e está na fase de ENVIO
  req.destroy(); // cliente desiste (rclone)
  await new Promise((r) => setTimeout(r, 100)); // deixa o servidor observar o close
  gate.resolve();
  // Espera o servidor assentar o cancelamento (upload concluído + checkpoint).
  for (let i = 0; i < 60 && storage.messages.size === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 100));

  assert.deepEqual(deletedIds, [], 'nenhuma parte ja enviada e apagada no aborto');
  assert.equal(storage.messages.size, 1, 'a parte ja aceita pelo Telegram fica para a retentativa');
  assert.equal(index.get(route), null, 'índice não pode ficar sujo');
});

test('merge em três vias preserva os envelopes e seleciona o meta.vault mais recente', async () => {
  const fileKey = Buffer.alloc(32, 12);
  function file(filePath, fileId) {
    return {
      path: filePath, type: 'file', mtime: 1, size: 7, parts: [{ msgId: 24, size: 7, encSize: 35 }],
      fileId, wrappedKey: wrapFileKey(masterKey, fileKey, fileId),
    };
  }
  const original = file('/shared', 'old-id');
  const replaced = file('/shared', 'new-id');
  const deleted = file('/deleted', 'deleted-id');
  const remoteAdded = file('/remote', 'remote-id');
  const oldVault = { salt: Buffer.alloc(32, 1).toString('base64'), keyCheck: createKeyCheck(masterKey), updatedAt: 10 };
  const newVault = { ...oldVault, keyCheck: createKeyCheck(masterKey), updatedAt: 20 };
  const base = { rev: 1, nodes: [original, deleted], meta: { vault: oldVault } };
  const local = { rev: 2, nodes: [replaced, deleted], meta: { vault: oldVault } };
  const remote = { rev: 3, nodes: [original, remoteAdded], meta: { vault: newVault } };

  const storage = new MemoryTelegram();
  const id = await storage.backupIndex(remote, null, masterKey);
  assert.deepEqual(await storage.findLatestIndex(null, null), {
    msgId: id, locked: true, rawBuf: storage.messages.get(id).bytes,
  });
  const { data } = await storage.findLatestIndex(null, masterKey);
  const outcome = mergeIndex(base, local, data);
  assert.equal(outcome.status, 'ready');
  const json = outcome.document;
  assert.equal(json.rev, 4);

  const restored = new IndexStore('unused.json');
  restored.fromJSON(json);
  assert.equal(restored.get('/deleted'), null);
  assert.deepEqual(restored.get('/shared'), replaced);
  assert.deepEqual(restored.get('/remote'), remoteAdded);
  for (const item of restored.toJSON().nodes.filter((node) => node.type === 'file')) {
    assert.deepEqual(unwrapFileKey(masterKey, item.wrappedKey, item.fileId), fileKey);
  }
  assert.deepEqual(restored.toJSON().meta.vault, newVault);
});

test('smoke opcional: rclone lista e lê o WebDAV cifrado', {
  skip: !process.env.TELEVAULT_TEST_RCLONE,
}, async (t) => {
  const { request, url } = await startDrive(t);
  const data = randomBytes(block + 23);
  assert.equal((await request('PUT', '/smoke.bin', { body: data })).status, 201);
  const options = ['--config', path.join(tmpdir(), 'televault-test-nonexistent.conf'), '--webdav-url', url, '--webdav-bearer-token', token];
  const rclone = process.env.TELEVAULT_TEST_RCLONE;
  const listing = await execFile(rclone, ['lsf', ':webdav:', ...options], { timeout: 10000 });
  assert.equal(listing.stdout.trim(), 'smoke.bin');
  const { stdout } = await execFile(rclone, ['cat', ':webdav:smoke.bin', '--offset', String(block - 5), '--count', '20', ...options], {
    timeout: 10000, encoding: 'buffer',
  });
  assert.deepEqual(stdout, data.subarray(block - 5, block + 15));
});

async function startEngine(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'televault-engine-test-'));
  const engine = new Engine({ dataDir: dir, rclonePath: path.join(dir, 'rclone.exe') });
  t.after(async () => {
    try {
      await engine.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return engine;
}

test('Engine exporta TVKEY1 protegido e importa em cofres novo e bloqueado', async (t) => {
  const source = await startEngine(t);
  await source.vaultConfigurar({ password: 'senha mestra de teste' });
  const exportPassword = 'senha de transporte';
  const { json, encrypted } = await source.vaultExportarPayload(exportPassword);
  assert.equal(encrypted, true);
  assert.equal(JSON.parse(json).encrypted, true);
  assert.equal(JSON.parse(json).format, 'TVKEY1');

  const target = await startEngine(t);
  assert.equal(target.vaultStatus(), 'sem-cofre');
  const imported = await target.vaultImportarPayload({ rawText: json, exportPassword, remember: false });
  assert.equal(imported.status, 'desbloqueado');
  assert.equal(imported.remembered, false);
  assert.deepEqual(target.index.toJSON().meta.vault, source.index.toJSON().meta.vault);

  const fromSource = await source.vaultExportarPayload();
  assert.equal(fromSource.encrypted, false);
  assert.equal((await target.vaultBloquear()).status, 'bloqueado');
  await assert.rejects(target.vaultExportarPayload(), /Desbloqueie o cofre/);
  const unlocked = await target.vaultImportarPayload({ rawText: fromSource.json, remember: false });
  assert.equal(unlocked.status, 'desbloqueado');
  const fromTarget = await target.vaultExportarPayload();
  assert.equal(JSON.parse(fromTarget.json).masterKey, JSON.parse(fromSource.json).masterKey);
});

test('Engine importa TVKEY1 e restaura um índice remoto TVLT1 bloqueado', async (t) => {
  const source = await startEngine(t);
  await source.vaultConfigurar({ password: 'senha do cofre remoto' });
  const { json } = await source.vaultExportarPayload();
  const key = Buffer.from(JSON.parse(json).masterKey, 'base64');
  const fileId = 'remote-file';
  const fileKey = Buffer.alloc(32, 27);
  const route = '/remoto.bin';
  source.index.putFile(route, {
    size: 7,
    parts: [{ msgId: 180, size: 7, encSize: 35 }],
    fileId,
    wrappedKey: wrapFileKey(key, fileKey, fileId),
  });

  const storage = new MemoryTelegram();
  const msgId = await storage.backupIndex(source.index.toJSON(), null, key);
  assert.equal(storage.messages.get(msgId).bytes.subarray(0, 5).toString('ascii'), 'TVLT1');

  const target = await startEngine(t);
  target.tg = storage;
  await target._loadIndex(false);
  assert.equal(target.vaultStatus(), 'bloqueado');
  assert.equal(target.state().vault.remoteLocked, true);
  assert.equal(target.index.get(route), null);

  const unlocked = await target.vaultImportarPayload({ rawText: json, remember: false });
  assert.equal(unlocked.status, 'desbloqueado');
  assert.equal(unlocked.remoteLocked, false);
  assert.equal(target.config.lastBackupMsgId, msgId);
  assert.deepEqual(target.index.toJSON().meta.vault, source.index.toJSON().meta.vault);

  await target.index.flushSave();
  const restored = new IndexStore(target.index.filePath());
  assert.equal(restored.load(), true);
  const node = restored.get(route);
  assert.deepEqual(node, source.index.get(route));
  assert.deepEqual(unwrapFileKey(key, node.wrappedKey, node.fileId), fileKey);
});

test('Engine.backupNow sem chave não publica JSON de um índice sem cofre', async (t) => {
  const engine = await startEngine(t);
  engine.index.putFile('/privado.txt', { size: 5, parts: [{ msgId: 46, size: 5 }] });
  assert.equal(engine.vaultStatus(), 'sem-cofre');
  assert.equal(engine._masterKey, null);

  const storage = new MemoryTelegram();
  storage.peer = {};
  engine.tg = storage;
  const publish = t.mock.method(storage, 'backupIndex', async (json) => {
    storage.messages.set(1, { bytes: Buffer.from(JSON.stringify(json)) });
    return 1;
  });

  assert.equal(await engine.backupNow(), undefined);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(storage.messages.size, 0);
  assert.equal(engine.config.lastBackupMsgId, undefined);
});

test('WebDAV interrompe um GET em andamento quando a época do cofre muda', async (t) => {
  let epoch = 1;
  const { storage, request, url } = await startDrive(t, { getVaultEpoch: () => epoch });
  const route = '/epoch.bin';
  const data = randomBytes(block + 83);
  assert.equal((await request('PUT', route, { body: data })).status, 201);

  const gate = Promise.withResolvers();
  const readChunk = storage._trecho.bind(storage);
  storage._trecho = async (part, offset, state, encrypted) => {
    if (offset === ENC_BLOCK_SIZE) await gate.promise;
    return readChunk(part, offset, state, encrypted);
  };

  let reader;
  try {
    const response = await fetch(url + route, {
      headers: { Authorization: 'Bearer ' + token, Connection: 'close' },
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(data.length));
    reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (size < block) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      chunks.push(value);
      size += value.length;
    }
    assert.deepEqual(Buffer.concat(chunks), data.subarray(0, block));

    epoch++;
    gate.resolve();
    await assert.rejects(reader.read(), TypeError);
  } finally {
    gate.resolve();
    if (reader) await reader.cancel().catch(() => {});
  }
});

test('backupNow serializado aguarda execução em andamento e aborta sem sobrescrever se findLatestIndex falhar com erro de decifragem', async (t) => {
  const engine = await startEngine(t);
  await engine.vaultConfigurar({ password: 'senha mestra backup' });
  engine.index.putFile('/arquivo.txt', { size: 4, parts: [{ msgId: 10, size: 4 }] });

  const storage = new MemoryTelegram();
  storage.peer = {};
  engine.tg = storage;

  const gate = Promise.withResolvers();
  let findCalls = 0;
  t.mock.method(storage, 'findLatestIndex', async () => {
    findCalls++;
    if (findCalls === 1) {
      await gate.promise;
      return null;
    }
    throw Object.assign(new Error('Unsupported state or unable to authenticate data'), {
      code: 'ERR_OSSL_EVP_BAD_DECRYPT',
    });
  });
  const publish = t.mock.method(storage, 'backupIndex', MemoryTelegram.prototype.backupIndex);

  const first = engine.backupNow();
  const second = engine.backupNow();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(findCalls, 1);
  assert.equal(publish.mock.callCount(), 0);

  gate.resolve();
  await Promise.all([first, second]);

  // A terceira chamada é a verificação CAS pós-publish: ela falha (mock
  // lança) e o backup fecha como inconclusivo-válido, sem sobrescrever.
  assert.equal(findCalls, 3);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(engine.config.lastBackupMsgId, undefined, 'checkpoint não avança quando a publicação não pode ser confirmada por leitura');
  assert.equal(storage.messages.size, 1);
});

test('vaultImportarPayload faz rollback de config/index se saveConfig falhar, mantendo o estado anterior sem ativar a chave', async (t) => {
  const source = await startEngine(t);
  await source.vaultConfigurar({ password: 'senha origem' });
  const { json } = await source.vaultExportarPayload();

  const target = await startEngine(t);
  target.config.letter = 'Z';
  target.index.putFile('/local.txt', { size: 3, parts: [{ msgId: 5, size: 3 }] });
  const prevConfig = structuredClone(target.config);
  const prevIndex = target.index.toJSON();

  target.saveConfig = () => {
    throw new Error('falha simulada ao salvar config');
  };

  await assert.rejects(
    target.vaultImportarPayload({ rawText: json, remember: false }),
    /falha simulada ao salvar config/,
  );

  assert.equal(target._masterKey, null);
  assert.equal(target.vaultStatus(), 'sem-cofre');
  assert.deepEqual(target.config, prevConfig);
  assert.deepEqual({ ...target.index.toJSON(), savedAt: 0 }, { ...prevIndex, savedAt: 0 });
});

test('DriveServer.start usa porta preferencial e faz fallback em EADDRINUSE', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'televault-port-test-'));
  const index = new IndexStore(path.join(dir, 'index.json'));
  const storage = new MemoryTelegram();
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;

  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const freePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const logs = [];
  const srv1 = new DriveServer({
    index, storage, tmpDir: path.join(dir, 'p1'), token,
    getMasterKey: () => masterKey, log: (...a) => logs.push(a.join(' ')),
  });
  const srv2 = new DriveServer({
    index, storage, tmpDir: path.join(dir, 'p2'), token,
    getMasterKey: () => masterKey, log: (...a) => logs.push(a.join(' ')),
  });
  t.after(async () => {
    await srv1.close();
    await srv2.close();
    await new Promise((resolve) => blocker.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  const boundPreferred = await srv1.start(freePort);
  assert.equal(boundPreferred, freePort);

  const boundFallback = await srv2.start(occupiedPort);
  assert.ok(Number.isInteger(boundFallback) && boundFallback > 0);
  assert.notEqual(boundFallback, occupiedPort);
  assert.ok(logs.some((l) => l.includes('EADDRINUSE')));
});

test('Engine gera webdavToken uma única vez e reutiliza o token persistido', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'televault-token-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));

  let saved = null;
  let saveCalls = 0;
  const e1 = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: {},
    saveConfig: (cfg) => { saveCalls++; saved = structuredClone(cfg); },
  });
  t.after(() => e1.shutdown());

  assert.match(e1.token, /^[0-9a-f]{48}$/);
  assert.equal(e1.config.webdavToken, e1.token);
  assert.equal(saveCalls, 1);
  assert.equal(saved.webdavToken, e1.token);

  let saveCalls2 = 0;
  const e2 = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config: saved,
    saveConfig: () => { saveCalls2++; },
  });
  t.after(() => e2.shutdown());

  assert.equal(e2.token, e1.token);
  assert.equal(saveCalls2, 0);
});

test('migrateOrphanVfsCaches move caches órfãos com Dirty:true sem sobrescrever existentes', async (t) => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), 'televault-vfsmig-test-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true, maxRetries: 3 }));

  const active = '：webdav{active111}';
  const dirtyOrphan = '：webdav{old222}';
  const cleanOrphan = '：webdav{clean333}';

  await mkdir(path.join(cacheDir, 'vfs', active), { recursive: true });
  await mkdir(path.join(cacheDir, 'vfsMeta', active), { recursive: true });
  await writeFile(path.join(cacheDir, 'vfs', active, 'existing.txt'), 'keep-active');
  await writeFile(path.join(cacheDir, 'vfsMeta', active, 'existing.txt'), JSON.stringify({ Dirty: false }));

  await mkdir(path.join(cacheDir, 'vfs', dirtyOrphan, 'sub'), { recursive: true });
  await mkdir(path.join(cacheDir, 'vfsMeta', dirtyOrphan, 'sub'), { recursive: true });
  await writeFile(path.join(cacheDir, 'vfs', dirtyOrphan, 'sub', 'pending.txt'), 'payload-dirty');
  await writeFile(path.join(cacheDir, 'vfsMeta', dirtyOrphan, 'sub', 'pending.txt'), JSON.stringify({ Dirty: true }));
  await writeFile(path.join(cacheDir, 'vfs', dirtyOrphan, 'existing.txt'), 'should-not-overwrite');
  await writeFile(path.join(cacheDir, 'vfsMeta', dirtyOrphan, 'existing.txt'), JSON.stringify({ Dirty: true }));

  await mkdir(path.join(cacheDir, 'vfs', cleanOrphan), { recursive: true });
  await mkdir(path.join(cacheDir, 'vfsMeta', cleanOrphan), { recursive: true });
  await writeFile(path.join(cacheDir, 'vfs', cleanOrphan, 'clean.txt'), 'stay-clean');
  await writeFile(path.join(cacheDir, 'vfsMeta', cleanOrphan, 'clean.txt'), JSON.stringify({ Dirty: false }));

  const res = migrateOrphanVfsCaches(cacheDir, active);
  assert.deepEqual(res, { migratedDirs: [dirtyOrphan], movedFiles: 2 });

  assert.equal(await readFile(path.join(cacheDir, 'vfs', active, 'sub', 'pending.txt'), 'utf8'), 'payload-dirty');
  assert.deepEqual(JSON.parse(await readFile(path.join(cacheDir, 'vfsMeta', active, 'sub', 'pending.txt'), 'utf8')), { Dirty: true });
  assert.equal(await readFile(path.join(cacheDir, 'vfs', active, 'existing.txt'), 'utf8'), 'keep-active');
  assert.equal(await readFile(path.join(cacheDir, 'vfs', cleanOrphan, 'clean.txt'), 'utf8'), 'stay-clean');
});

test('transfersSimultaneas é clampada entre 1 e 100 (padrão 4) em Engine e repassada para DriveServer/Mounter', async (t) => {
  assert.equal(clampTransfers(undefined), 4);
  assert.equal(clampTransfers(null), 4);
  assert.equal(clampTransfers('abc'), 4);
  assert.equal(clampTransfers(0), 1);
  assert.equal(clampTransfers(-5), 1);
  assert.equal(clampTransfers(99), 99);
  assert.equal(clampTransfers(150), 100);
  assert.equal(clampTransfers(7), 7);

  const engine = await startEngine(t);
  await engine.vaultConfigurar({ password: 'senha teste' });
  assert.equal(engine.readOptions().transfersSimultaneas, 4);
  assert.equal(engine.state().transfersSimultaneas, 4);

  engine.saveOptions({ transfersSimultaneas: 99 });
  assert.equal(engine.config.transfersSimultaneas, 99);
  assert.equal(engine.readOptions().transfersSimultaneas, 99);

  engine.saveOptions({ transfersSimultaneas: 150 });
  assert.equal(engine.config.transfersSimultaneas, 100);
  assert.equal(engine.readOptions().transfersSimultaneas, 100);

  engine.saveOptions({ transfersSimultaneas: 0 });
  assert.equal(engine.config.transfersSimultaneas, 1);
  assert.equal(engine.readOptions().transfersSimultaneas, 1);

  engine.saveOptions({ transfersSimultaneas: 6 });
  assert.equal(engine.config.transfersSimultaneas, 6);
  assert.equal(engine.state().transfersSimultaneas, 6);

  let maxUploadsSeen = null;
  engine.server = {
    port: 12345,
    active: new Map(),
    setMaxUploads: (n) => { maxUploadsSeen = n; return n; },
    close: async () => {},
  };
  if (process.platform === 'win32') {
    let nativeStarted = false;
    engine.setNativeMount({
      get running() { return nativeStarted; },
      syncRootPath: path.join(engine.dataDir, 'TeleVault'),
      async start() { nativeStarted = true; return true; },
      async stop() { nativeStarted = false; },
    });
    await engine.mount('T');
    assert.equal(nativeStarted, true);
  } else {
    let rcloneMounted = false;
    Object.assign(engine.mounter, {
      mount: async () => { rcloneMounted = true; return { letter: 'T', mountPath: 'T:' }; },
      unmount: async () => { rcloneMounted = false; },
    });
    await engine.mount('T');
    assert.equal(rcloneMounted, true);
  }
  engine.saveOptions({ transfersSimultaneas: 8 });
  assert.equal(maxUploadsSeen, 8);
});

test('listMissingMedia e Engine.verifyMissingSync identificam mídias novas e ignoram já indexadas', async (t) => {
  const engine = await startEngine(t);
  const refSelf = { type: 'self' };
  const refCanal = { type: 'channel', id: '777', hash: 'abc' };

  engine.index.mkdirp('/Telegram/Mensagens Salvas/Fotos');
  engine.index.putFile('/Telegram/Mensagens Salvas/Fotos/ja_existe.jpg', {
    size: 100,
    parts: [{ msgId: 10, size: 100, chat: refSelf }],
  });

  const fakeTg = {
    async *scanMedia(ref) {
      if (ref.type === 'self') {
        yield { msg: { id: 10, date: 1700000000 }, info: { name: 'ja_existe.jpg', size: 100, mime: 'image/jpeg' } };
        yield { msg: { id: 11, date: 1700000010 }, info: null }; // sticker/voz/gif ignorado
        yield { msg: { id: 12, date: 1700000020 }, info: { name: 'novo_doc.pdf', size: 2500, mime: 'application/pdf' } };
      } else if (ref.type === 'channel') {
        yield { msg: { id: 20, date: 1700000030 }, info: { name: 'video.mp4', size: 8000, mime: 'video/mp4' } };
      }
    },
  };

  const res = await listMissingMedia(fakeTg, engine.index, [
    { key: 'self', title: 'Mensagens Salvas', ref: refSelf, lastId: 0 },
    { key: 'c777', title: 'Canal Trabalho', ref: refCanal, lastId: 0 },
  ]);
  assert.equal(res.totalFaltantes, 2);
  assert.equal(res.totalBytes, 10500);
  assert.deepEqual(res.itens.map((x) => ({ id: x.id, msgId: x.msgId, name: x.name, category: x.category, size: x.size })), [
    { id: 'self:12', msgId: 12, name: 'novo_doc.pdf', category: 'Documentos', size: 2500 },
    { id: 'c777:20', msgId: 20, name: 'video.mp4', category: 'Vídeos', size: 8000 },
  ]);

  engine.tg = fakeTg;
  engine.saveSync({
    conversas: [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref: refSelf, on: true }],
  });
  const engineRes = await engine.verifyMissingSync();
  assert.equal(engineRes.totalFaltantes, 1);
  assert.equal(engineRes.totalBytes, 2500);
  assert.equal(engine.state().sync.faltantesSync.totalFaltantes, 1);

  // A verificacao padrao precisa incluir a lista completa, sem truncar em 200 itens por conversa.
  const manyMissingTg = {
    async *scanMedia() {
      for (let id = 1001; id <= 1235; id++) {
        yield { msg: { id, date: 1700000000 + id }, info: { name: `missing-${id}.bin`, size: 10, mime: 'application/octet-stream' } };
      }
    },
  };
  const allMissing = await listMissingMedia(manyMissingTg, engine.index, [
    { key: 'many', title: 'Arquivos pendentes', ref: refSelf, lastId: 0 },
  ]);
  assert.equal(allMissing.totalFaltantes, 235);
  assert.equal(allMissing.itens.length, 235);
});

test('sincronizarFaltantes busca mídias antigas mesmo quando o cursor da conversa já avançou', async (t) => {
  const engine = await startEngine(t);
  const ref = { type: 'self' };
  const minIds = [];
  const fakeTg = {
    async *scanMedia(_ref, minId) {
      minIds.push(minId);
      if (minId < 12) yield { msg: { id: 12, date: 1700000020 }, info: { name: 'arquivo_antigo.pdf', size: 2500, mime: 'application/pdf' } };
    },
  };
  engine.tg = fakeTg;
  engine.saveSync({ conversas: [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref, on: true, lastId: 50 }] });

  const pending = await engine.verifyMissingSync();
  assert.equal(pending.totalFaltantes, 1);
  assert.equal(minIds[0], 0, 'a verificação deve examinar o histórico, não apenas mensagens posteriores ao cursor');

  const imported = await engine.sincronizarFaltantes();
  assert.equal(imported, 1);
  assert.equal(minIds[1], 11, 'a sincronização deve voltar ao ponto anterior à mídia faltante');
  assert.equal(engine.index.stats().files, 1);
});

test('sincronizarFaltantes busca mídias antigas mesmo quando o cursor da conversa já avançou', async (t) => {
  const engine = await startEngine(t);
  const ref = { type: 'self' };
  const minIds = [];
  const fakeTg = {
    async *scanMedia(_ref, minId) {
      minIds.push(minId);
      if (minId < 12) yield { msg: { id: 12, date: 1700000020 }, info: { name: 'arquivo_antigo.pdf', size: 2500, mime: 'application/pdf' } };
    },
  };
  engine.tg = fakeTg;
  engine.saveSync({ conversas: [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref, on: true, lastId: 50 }] });

  const pending = await engine.verifyMissingSync();
  assert.equal(pending.totalFaltantes, 1);
  assert.equal(minIds[0], 0, 'a verificação deve examinar o histórico, não apenas mensagens posteriores ao cursor');

  const imported = await engine.sincronizarFaltantes();
  assert.equal(imported, 1);
  assert.equal(minIds[1], 11, 'a sincronização deve voltar ao ponto anterior à mídia faltante');
  assert.equal(engine.index.stats().files, 1);
});
test('verifyIntegrity não gera falsos positivos para arquivos sincronizados em claro e valida cifrados', async (t) => {
  const engine = await startEngine(t);
  await engine.vaultConfigurar({ password: 'senha integridade' });

  // Arquivo sincronizado do Telegram (em claro, sem encSize/fileId/wrappedKey)
  engine.index.mkdirp('/Telegram/Mensagens Salvas/Fotos');
  engine.index.putFile('/Telegram/Mensagens Salvas/Fotos/sincronizada.jpg', {
    size: 500,
    parts: [{ msgId: 100, size: 500, chat: { type: 'self' } }],
  });

  // Arquivo cifrado válido pelo cofre
  const fileId = 'enc-file-1';
  const fileKey = randomBytes(32);
  engine.index.putFile('/privado.bin', {
    size: 64,
    parts: [{ msgId: 101, size: 64, encSize: encryptedSizeForPlain(64) }],
    fileId,
    wrappedKey: wrapFileKey(engine._masterKey, fileKey, fileId),
  });

  const okRes = await engine.verifyIntegrity();
  assert.equal(okRes.ok, true);
  assert.equal(okRes.checkedFiles, 2);
  assert.equal(okRes.encryptedFiles, 1);
  assert.equal(okRes.plainFiles, 1);
  assert.equal(okRes.errors.length, 0);

  // Arquivo marcado com encSize mas sem wrappedKey/fileId deve falhar
  engine.index.putFile('/corrompido.bin', {
    size: 32,
    parts: [{ msgId: 102, size: 32, encSize: encryptedSizeForPlain(32) }],
  });
  const failRes = await engine.verifyIntegrity();
  assert.equal(failRes.ok, false);
  assert.equal(failRes.plainFiles, 1);
  assert.equal(failRes.errors.length, 1);
  assert.equal(failRes.errors[0].path, '/corrompido.bin');
});
