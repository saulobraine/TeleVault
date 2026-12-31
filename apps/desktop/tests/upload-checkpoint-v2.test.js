'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const cryptoMod = require('../src/crypto');

function checkpoint(reqPath = '/v2.bin') {
  return {
    v: 1, reqPath, totalPlain: 300, partSizeMib: 1,
    contentSha256: 'ab'.repeat(32), fileId: '123',
    wrappedKey: { v: 1, iv: 'iv', tag: 'tag', ct: 'ciphertext' },
    ref: { type: 'channel', id: '10', hash: '20' }, parts: [],
  };
}

function publication(partIndex, ownerId, randomId, status = 'prepared') {
  return { status, partIndex, ownerId, randomId, reservationId: `reservation-${partIndex}`, ...(status === 'confirmed' ? { msgId: 200 + partIndex } : {}) };
}

test('checkpoint v2 serializa mutações concorrentes sem lost update e aceita commits fora de ordem', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  await store.save(checkpoint());
  await Promise.all([0, 1, 2].map((i) => store.updatePublication('/v2.bin', publication(i, `bot-${i}`, String(101 + i)))));
  let loaded = await store.load('/v2.bin');
  assert.equal(loaded.v, 2);
  assert.deepEqual(loaded.publications.map((p) => p.partIndex).sort(), [0, 1, 2]);
  await Promise.all([0, 1, 2].map((i) => store.updatePublication('/v2.bin', publication(i, `bot-${i}`, String(101 + i), 'confirmed'))));
  await Promise.all([2, 0, 1].map((i) => store.commitPublication('/v2.bin', { partIndex: i, msgId: 200 + i, plainSize: 100, encSize: 128 })));
  loaded = await store.load('/v2.bin');
  assert.deepEqual(loaded.parts.map((p) => p.partIndex), [0, 1, 2]);
  assert.ok(loaded.publications.every((p) => p.status === 'committed'));
});

test('checkpoint v2 impede downgrade e rejeita identidade divergente', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-state-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  await store.save(checkpoint());
  await store.updatePublication('/v2.bin', publication(0, 'bot-a', '101'));
  await store.updatePublication('/v2.bin', publication(0, 'bot-a', '101', 'confirmed'));
  await assert.rejects(store.updatePublication('/v2.bin', publication(0, 'bot-a', '999')), (error) => error?.code === 'ECHECKPOINTTRANSITION');
  const loaded = await store.load('/v2.bin');
  assert.equal(loaded.publications[0].status, 'confirmed');
  assert.equal(loaded.publications[0].randomId, '101');
});

test('checkpoint v1 migra pendingPublication conservadoramente', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-migrate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  const legacy = checkpoint('/legacy.bin');
  legacy.parts = [{ partIndex: 0, msgId: 10, plainSize: 100, encSize: 128 }];
  legacy.pendingPublication = { partIndex: 1, ownerId: 'bot-b', reservationId: 'lease-durable-1' };
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(store.filePathFor('/legacy.bin'), JSON.stringify(legacy));
  const loaded = await store.load('/legacy.bin');
  assert.equal(loaded.v, 2);
  assert.equal(loaded.publications.length, 2);
  assert.equal(loaded.publications.find((p) => p.partIndex === 1).status, 'unknown');
  assert.equal(loaded.publications.find((p) => p.partIndex === 1).ownerId, 'bot-b');
  assert.equal(loaded.publications.find((p) => p.partIndex === 1).reservationId, 'lease-durable-1');
});

test('checkpoint lista leases ambíguos e persiste reservationId legado antes da restauração', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-leases-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  const legacy = checkpoint('/lease.bin');
  legacy.pendingPublication = { partIndex: 0, ownerId: 'bot-legacy' };
  await store.save(legacy);
  const unresolved = await store.listUnresolvedPublications();
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].fileId, legacy.fileId);
  const publication = unresolved[0].publications[0];
  assert.equal(publication.status, 'unknown');
  await store.updatePublication('/lease.bin', { ...publication, reservationId: 'recovered-lease-1' });
  const loaded = await store.load('/lease.bin');
  assert.equal(loaded.pendingPublication.reservationId, 'recovered-lease-1');
  assert.equal(loaded.publications[0].reservationId, 'recovered-lease-1');
});

test('checkpoint v2 aceita commit idempotente da mesma parte', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-idempotent-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  await store.save(checkpoint());
  await store.updatePublication('/v2.bin', publication(0, 'bot-a', '101'));
  await store.updatePublication('/v2.bin', publication(0, 'bot-a', '101', 'confirmed'));
  const part = { partIndex: 0, msgId: 200, plainSize: 100, encSize: 128 };
  await store.commitPublication('/v2.bin', part);
  await assert.doesNotReject(store.commitPublication('/v2.bin', part));
});

test('checkpoint v2 rejeita journal committed sem parte correspondente', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-invalid-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  await store.save(checkpoint());
  await store.updatePublication('/v2.bin', publication(0, 'bot-a', '101'));
  const raw = JSON.parse(await fs.readFile(store.filePathFor('/v2.bin'), 'utf8'));
  raw.publications[0] = { ...raw.publications[0], status: 'committed', msgId: 200 };
  await fs.writeFile(store.filePathFor('/v2.bin'), JSON.stringify(raw));
  await assert.rejects(store.load('/v2.bin'), (error) => error?.code === 'ECHECKPOINTCORRUPT');
});


test('checkpoint v2 aceita partes committed esparsas ao validar retomada fora de ordem', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-sparse-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  const masterKey = Buffer.alloc(32, 7);
  const fileKey = Buffer.alloc(32, 9);
  const fileId = 'sparse-file';
  const base = {
    ...checkpoint('/sparse.bin'),
    fileId,
    totalPlain: 300,
    wrappedKey: cryptoMod.wrapFileKey(masterKey, fileKey, fileId),
    parts: [
      { partIndex: 0, msgId: 100, plainSize: 100, encSize: 128 },
      { partIndex: 2, msgId: 102, plainSize: 100, encSize: 128 },
    ],
    publications: [
      { status: 'committed', partIndex: 0, ownerId: 'bot-a', randomId: '1000', msgId: 100 },
      { status: 'committed', partIndex: 2, ownerId: 'bot-b', randomId: '1002', msgId: 102 },
    ],
  };
  await store.save(base);
  const loaded = await store.load('/sparse.bin');
  const resumedKey = store.validateMatch(loaded, {
    reqPath: '/sparse.bin', totalPlain: 300, partSizeMib: 1,
    contentSha256: 'ab'.repeat(32), partsMeta: [
      { plainSize: 100, encSize: 128 },
      { plainSize: 100, encSize: 128 },
      { plainSize: 100, encSize: 128 },
    ], masterKey,
  });
  assert.ok(resumedKey);
  assert.deepEqual(loaded.parts.map((part) => part.partIndex), [0, 2]);
  resumedKey.fill(0);
});


test('journal permite trocar owner somente depois de rejeicao RPC definitiva persistida', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-cp-v2-rejected-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new UploadCheckpointStore(dir);
  await store.save(checkpoint('/rejected.bin'));
  await store.updatePublication('/rejected.bin', publication(0, 'bot-a', '1001'));
  await store.updatePublication('/rejected.bin', { ...publication(0, 'bot-a', '1001'), status: 'sending' });
  await store.updatePublication('/rejected.bin', { ...publication(0, 'bot-a', '1001'), status: 'rejected' });
  await store.updatePublication('/rejected.bin', publication(0, 'primary', '1001'));
  const loaded = await store.load('/rejected.bin');
  assert.equal(loaded.publications[0].ownerId, 'primary');
  assert.equal(loaded.publications[0].status, 'prepared');
  assert.equal(loaded.publications[0].randomId, '1001');
});
