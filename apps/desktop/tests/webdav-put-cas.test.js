'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { indexNodeVersionToken } = require('../src/index-store/version');

function loadPutWithFakes(t, mocks) {
  const putPath = require.resolve('../src/webdav/put.js');
  const originalLoad = Module._load;
  delete require.cache[putPath];
  Module._load = function(request, parent) {
    if (parent?.filename === putPath && request === './put-receive') return mocks.putReceive;
    if (parent?.filename === putPath && request === './put-upload') return mocks.putUpload;
    if (parent?.filename === putPath && request === './upload-checkpoint') return mocks.uploadCheckpoint || { checkpointPartsToIndexParts: (parts) => parts };
    if (parent?.filename === putPath && request === './orphans') return mocks.orphans || { deleteOrphanParts: async () => {} };
    return originalLoad.apply(this, arguments);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[putPath];
  });
  return require(putPath).handlePut;
}

function makeRequest(headers) {
  const req = new EventEmitter();
  req.headers = headers;
  req.destroyed = false;
  req.aborted = false;
  req.complete = true;
  req.pause = () => {};
  req.resume = () => { req.resumed = true; };
  req.destroy = () => { req.destroyed = true; };
  return req;
}

function makeResponse() {
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = (status) => { res.status = status; };
  res.end = (body) => { res.body = body; res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function makeTracker() {
  return { id: 'transfer-1', started: Date.now(), manualPaused: false, paused: false, speedBps: 0, set() {} };
}

function makeContext(currentNode, onPutFile) {
  return {
    index: {
      get(path) { return path === '/doc.bin' ? currentNode() : { path: '/', type: 'dir' }; },
      putFile: onPutFile,
    },
    storage: {},
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cas-')),
    log() {},
    onActivity() {},
    onTransferComplete() {},
    getMasterKey: () => Buffer.alloc(32, 1),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
    uploads: { acquire: async () => ({}), acquireSendSlot: async () => ({}), release() {} },
    _track: () => makeTracker(),
    registerTransferControl() {},
    _tmpInUse: new Set(),
  };
}

test('PUT compare-and-swap at commit rejects remote changes during part upload and only rolls back new parts', async (t) => {
  const oldNode = { path: '/doc.bin', type: 'file', size: 7, mtime: 100, fileId: 'old-file', parts: [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'old' } };
  const changedNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'remote-new-file', parts: [{ msgId: 2, size: 9, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'new' } };
  const newParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 } }];
  let currentNode = oldNode;
  let committed = 0;
  let oldPartsDeleted = 0;
  let checkpointRemoves = 0;
  const rolledBack = [];
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: oldNode }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        state.uploadedParts = newParts;
        state.ref = { chat: { type: 'channel', id: 7 } };
        state.totalPlain = 7;
        state.totalEnc = 7;
        // A concurrent local-index/remote-sync update arrives while the fake upload is pending.
        currentNode = changedNode;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts(_ctx, parts) { rolledBack.push(...parts); },
      createCheckpointStore: () => ({ async remove() { checkpointRemoves++; }, async load() { return null; } }),
    },
    orphans: { async deleteOrphanParts() { oldPartsDeleted++; } },
  });
  const ctx = makeContext(() => currentNode, () => { committed++; return oldNode.parts; });
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(oldNode),
    'content-length': '7',
  });
  const res = makeResponse();
  await handlePut(ctx, req, res, '/doc.bin');

  assert.equal(res.status, 412);
  assert.match(res.body, /versão remota mudou/);
  assert.equal(committed, 0, 'stale bytes must not replace the current IndexNode');
  assert.deepEqual(rolledBack, newParts, 'rollback is scoped to the newly uploaded parts');
  assert.equal(checkpointRemoves, 1);
  assert.equal(oldPartsDeleted, 0, 'previous committed parts must remain untouched');
  assert.equal(currentNode, changedNode);
});

test('PUT rejects a stale expected version before receive/encrypt/upload begins', async (t) => {
  const currentNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'current', parts: [] };
  let uploadWork = 0;
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: currentNode }),
      async receiveAndEncryptPut() { uploadWork++; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts() { uploadWork++; return { id: 'unused', started: Date.now() }; },
      async rollbackUploadedParts() {},
      createCheckpointStore: () => ({ async remove() {}, async load() { return null; } }),
    },
  });
  const ctx = makeContext(() => currentNode, () => { uploadWork++; return []; });
  const req = makeRequest({ 'x-televault-expected-index-version': `tv1:${'0'.repeat(64)}` });
  const res = makeResponse();
  await handlePut(ctx, req, res, '/doc.bin');

  assert.equal(res.status, 412);
  assert.equal(uploadWork, 0);
  assert.equal(req.resumed, true);
});

test('PUT grava no indice o mtime do arquivo-fonte do header, nao a hora do commit', async (t) => {
  const seen = [];
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut(_ctx, _req, state) { state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        state.uploadedParts = [{ msgId: 42, size: 7, chat: { type: 'channel', id: 7 } }];
        state.totalPlain = 7;
        state.totalEnc = 7;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts() {},
      createCheckpointStore: () => ({ async remove() {}, async load() { return null; } }),
    },
    orphans: { async deleteOrphanParts() {} },
  });
  const ctx = makeContext(() => null, (_path, args) => { seen.push(args); return []; });
  await handlePut(ctx, makeRequest({ 'content-length': '7', 'x-televault-source-mtime-ms': '1700000000000' }), makeResponse(), '/doc.bin');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mtime, 1700000000000);

  seen.length = 0;
  await handlePut(ctx, makeRequest({ 'content-length': '7', 'x-televault-source-mtime-ms': 'abc' }), makeResponse(), '/doc.bin');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mtime, undefined, 'header invalido e ignorado (fallback para a hora do commit)');
});


// ---- F2 D3: invalid header coverage + best-effort 412/post-commit cleanup ----

function casFakes(t, { race = false, rollback = null, remove = null } = {}) {
  const oldNode = { path: '/doc.bin', type: 'file', size: 7, mtime: 100, fileId: 'old-file', parts: [{ msgId: 1, size: 7, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'old' } };
  const changedNode = { path: '/doc.bin', type: 'file', size: 9, mtime: 200, fileId: 'remote-new-file', parts: [{ msgId: 2, size: 9, chat: { type: 'channel', id: 7 } }], wrappedKey: { nonce: 'new' } };
  let currentNode = oldNode;
  let committed = 0;
  let received = 0;
  let uploaded = 0;
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: oldNode }),
      async receiveAndEncryptPut(_ctx, _req, state) { received++; state.totalPlain = 7; state.totalEnc = 7; },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts(_ctx, _path, state) {
        uploaded++;
        state.uploadedParts = [{ msgId: 99, size: 7, chat: { type: 'channel', id: 7 } }];
        state.ref = { type: 'channel', id: 7 };
        state.totalPlain = 7;
        state.totalEnc = 7;
        if (race) currentNode = changedNode;
        return { id: 'upload-1', started: Date.now() };
      },
      async rollbackUploadedParts(...args) { if (rollback) return rollback(...args); },
      createCheckpointStore: () => ({ async remove() { if (remove) return remove(); }, async load() { return null; } }),
    },
    orphans: { async deleteOrphanParts() {} },
  });
  const ctx = makeContext(() => currentNode, () => { committed++; return oldNode.parts; });
  return { handlePut, ctx, oldNode, committedCount: () => committed, receivedCount: () => received, uploadedCount: () => uploaded };
}

test('PUT com header lixo responde 400 sem receive/upload', async (t) => {
  const f = casFakes(t);
  const req = makeRequest({ 'x-televault-expected-index-version': 'lixo' });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 400);
  assert.match(res.body, /Precondição de versão inválida/);
  assert.equal(f.receivedCount(), 0);
  assert.equal(f.uploadedCount(), 0);
  assert.equal(req.resumed, true);
});

test('PUT com header em array responde 400 sem receive/upload', async (t) => {
  const f = casFakes(t);
  const req = makeRequest({ 'x-televault-expected-index-version': [indexNodeVersionToken(f.oldNode)] });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 400);
  assert.equal(f.uploadedCount(), 0);
});

test('PUT com header acima de 80 chars responde 400 sem upload', async (t) => {
  const f = casFakes(t);
  const req = makeRequest({ 'x-televault-expected-index-version': 'x'.repeat(81) });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 400);
  assert.equal(f.uploadedCount(), 0);
});

test('PUT absent com nó existente responde 412 prévio sem upload', async (t) => {
  const f = casFakes(t);
  const req = makeRequest({ 'x-televault-expected-index-version': 'absent' });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 412);
  assert.equal(f.receivedCount(), 0);
  assert.equal(f.uploadedCount(), 0);
  assert.equal(req.resumed, true);
});

test('PUT aceita token em maiúsculas e commita', async (t) => {
  const f = casFakes(t);
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(f.oldNode).toUpperCase(),
    'content-length': '7',
  });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 204);
  assert.equal(f.committedCount(), 1);
});

test('PUT CAS: rollback lançando ainda responde 412', async (t) => {
  const f = casFakes(t, { race: true, rollback: () => { throw new Error('rollback-boom'); } });
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(f.oldNode),
    'content-length': '7',
  });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 412, 'cleanup failure must not suppress the 412');
  assert.match(res.body, /versão remota mudou durante o envio/);
  assert.equal(f.committedCount(), 0);
});

test('PUT CAS: remove do checkpoint lançando ainda responde 412', async (t) => {
  const f = casFakes(t, { race: true, remove: () => { throw new Error('remove-boom'); } });
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(f.oldNode),
    'content-length': '7',
  });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 412, 'checkpoint remove failure must not suppress the 412');
  assert.equal(f.committedCount(), 0);
});

test('PUT pós-commit: remove do checkpoint lançando ainda responde sucesso', async (t) => {
  const f = casFakes(t, { remove: () => { throw new Error('remove-boom'); } });
  const req = makeRequest({
    'x-televault-expected-index-version': indexNodeVersionToken(f.oldNode),
    'content-length': '7',
  });
  const res = makeResponse();
  await f.handlePut(f.ctx, req, res, '/doc.bin');
  assert.equal(res.status, 204, 'post-commit cleanup failure must not turn success into 500');
  assert.equal(f.committedCount(), 1);
});

test('cancelamento no receive preserva o checkpoint ja existente: nada e jornalizado nem apagado', async (t) => {
  // Decisao do usuario (auditoria 2026-12): um PUT cancelado nao apaga partes
  // ja enviadas. O checkpoint anterior (mesmo path) continua sendo a testemunha
  // da retentativa; sem deleteMessages no storage, nada ia para o journal
  // antes — agora nem a tentativa de jornalizar/apagar acontece.
  const stale = { v: 1, reqPath: '/doc.bin', parts: [{ partIndex: 0, msgId: 5, plainSize: 7, encSize: 7 }] };
  let orphanDeleteCalls = 0;
  let checkpointRemoves = 0;
  const handlePut = loadPutWithFakes(t, {
    putReceive: {
      validatePutTarget: () => ({ ok: true, existing: null }),
      async receiveAndEncryptPut() { throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' }); },
      cleanupPutParts() {},
    },
    putUpload: {
      async uploadEncryptedParts() { throw new Error('nao-deve-chegar'); },
      async rollbackUploadedParts() { throw new Error('nao-deve-apagar-parte-enviada'); },
      createCheckpointStore: () => ({ async load() { return stale; }, async remove() { checkpointRemoves++; } }),
    },
    orphans: { async deleteOrphanParts(_storage, _index, _log, parts) { orphanDeleteCalls++; return parts; } },
    uploadCheckpoint: { checkpointPartsToIndexParts: (checkpoint) => checkpoint.parts },
  });
  const ctx = makeContext(() => null, () => []);
  const req = makeRequest({ 'content-length': '7' });
  const res = makeResponse();
  await assert.rejects(handlePut(ctx, req, res, '/doc.bin'), /cancelado/);
  assert.equal(orphanDeleteCalls, 0, 'cancelamento nao apaga parte de upload em andamento');
  assert.equal(checkpointRemoves, 0, 'checkpoint existente e mantido para a proxima tentativa');
  const journalPath = path.join(ctx.tmpDir, 'checkpoints', 'orphan-deletes.json');
  assert.equal(fs.existsSync(journalPath), false, 'nada vai para o journal de orfaos');
});
