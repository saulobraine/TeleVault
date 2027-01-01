'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UploadPublicationJournal } = require('../src/telegram/upload-publication-journal');
const { UploadPartCheckpointStore } = require('../src/telegram/upload-part-checkpoint');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { reconcileConfirmedPublications } = require('../src/webdav/publication-reconciliation');

function testKeyProvider(seed = 0x5a) {
  const key = Buffer.alloc(32, seed);
  return {
    async resolveKey() {
      return { kid: 'test-kid-1', key: Buffer.from(key) };
    },
  };
}

test('concorrência na preparação de uma operação mantém um único randomId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-race-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const records = await Promise.all([
      journal.prepare('same-operation', 'primary', '111'),
      journal.prepare('same-operation', 'bot-a', '222'),
      journal.prepare('same-operation', 'primary', '333'),
    ]);
    assert.equal(new Set(records.map((item) => item.randomId)).size, 1);
    assert.equal(new Set(records.map((item) => item.ownerId)).size, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('publication journal survives restart and confirms/acknowledges the same operation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-journal-'));
  try {
    const first = new UploadPublicationJournal(dir, () => 100);
    const pending = await first.prepare('put-1:part:2', 'bot-a', '123456789');
    const restarted = new UploadPublicationJournal(dir, () => 200);
    const recovered = await restarted.load('put-1:part:2');
    assert.equal(recovered.randomId, pending.randomId);
    assert.equal(recovered.ownerId, 'bot-a');
    const confirmed = await restarted.confirm(recovered, 777);
    assert.equal(confirmed.state, 'confirmed');
    assert.equal((await first.load('put-1:part:2')).msgId, 777);
    await first.acknowledge('put-1:part:2');
    assert.equal(await restarted.load('put-1:part:2'), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rejeição explícita de autorização retorna publicação ao estado preparado para migração', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-rejected-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const pending = await journal.prepare('rejected-op', 'bot-a', '123456789');
    const sending = await journal.markSending(pending);
    const rejected = await journal.markRejected(sending);
    const migrated = await journal.changeOwner(rejected, 'primary');
    assert.equal(migrated.ownerId, 'primary');
    assert.equal(migrated.publicationStatus, 'prepared');
    assert.equal(migrated.randomId, pending.randomId);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('journal bloqueia migração de owner após envio ambíguo e preserva identidade', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-ambiguous-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const pending = await journal.prepare('ambiguous-op', 'bot-a', '123456789');
    const sending = await journal.markSending(pending);
    const unknown = await journal.markUnknown(sending);
    await assert.rejects(() => journal.changeOwner(unknown, 'primary'), (error) => error.code === 'EPUBLICATIONAMBIGUOUS');
    const reloaded = await journal.load('ambiguous-op');
    assert.equal(reloaded.ownerId, 'bot-a');
    assert.equal(reloaded.randomId, '123456789');
    assert.equal(reloaded.publicationStatus, 'unknown');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('uploadFile após reinício devolve msgId confirmado sem nova chamada Telegram', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-restart-'));
  try {
    const filePath = path.join(dir, 'payload.bin');
    await fs.writeFile(filePath, 'payload');
    const first = new UploadPublicationJournal(path.join(dir, 'journal'));
    const peerFingerprint = crypto.createHash('sha256').update('className=|channelId=|chatId=|userId=|accessHash=', 'utf8').digest('hex');
    const pending = await first.prepare('put-stable:part:0', 'bot-a', '987654321', undefined, peerFingerprint);
    await first.confirm(pending, 456);
    const { TelegramStorage } = require('../src/telegram');
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {}, publicationJournalDir: path.join(dir, 'journal') });
    storage._botPoolFor = () => { throw new Error('não deve adquirir bot para publicação já confirmada'); };
    const result = await storage.uploadFile(
      filePath, 'payload.bin', '', undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, 'put-stable:part:0',
    );
    assert.deepEqual(result, { msgId: 456, size: 7 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('troca de identidade da conta bloqueia recuperação em vez de publicar com outro auth key', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-owner-change-'));
  try {
    const filePath = path.join(dir, 'file.bin');
    await fs.writeFile(filePath, 'x');
    const journal = new UploadPublicationJournal(path.join(dir, 'journal'));
    const fingerprint = crypto.createHash('sha256').update('primary:primary:old-session', 'utf8').digest('hex');
    const peerFingerprint = crypto.createHash('sha256').update('className=|channelId=|chatId=|userId=|accessHash=', 'utf8').digest('hex');
    await journal.prepare('same-operation', 'primary', '123', fingerprint, peerFingerprint);
    const { TelegramStorage } = require('../src/telegram');
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {}, publicationJournalDir: path.join(dir, 'journal') });
    storage.client = { session: { save: () => 'new-session' } };
    const owner = { id: 'primary', name: 'Principal', isPrimary: true, pool: {} };
    storage._botPoolFor = () => ({
      acquireEntry: async (preferredId) => {
        assert.equal(preferredId, 'primary');
        return owner;
      },
      releaseEntry: () => {},
    });
    let uploads = 0;
    storage._tryParallelUpload = async () => { uploads++; return { size: 1 }; };
    await assert.rejects(
      () => storage.uploadFile(
        filePath, 'file.bin', '', undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, 'same-operation',
      ),
      /Identidade da conta Telegram mudou/,
    );
    assert.equal(uploads, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('different intentional operations receive independent randomIds', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-journal-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const first = await journal.prepare('intent-a', 'primary', '111');
    const second = await journal.prepare('intent-b', 'primary', '222');
    assert.notEqual(first.operationId, second.operationId);
    assert.notEqual(first.randomId, second.randomId);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('part checkpoint HMAC v2 can be retained until publication acknowledgement and rejects tampered MAC', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-checkpoint-'));
  try {
    const store = new UploadPartCheckpointStore(dir, { keyProvider: testKeyProvider() });
    const target = { fileId: 'file-1', totalParts: 2, partBytes: 512, contentSha256: 'a'.repeat(64), ownerId: 'bot-a', dcId: 2 };
    const tracker = store.createTracker(target);
    await tracker.markCompleted(0);
    await tracker.finish(true);
    const retained = await store.load('file-1', 'bot-a', 2);
    assert.equal(retained.v, 2);
    assert.equal(retained.kid, 'test-kid-1');
    assert.deepEqual(retained.completedParts, [0]);

    const otherKeyStore = new UploadPartCheckpointStore(dir, { keyProvider: testKeyProvider(0x99) });
    assert.equal(await otherKeyStore.load('file-1', 'bot-a', 2), null);

    await store.remove('file-1', 'bot-a', 2);
    assert.equal(await store.load('file-1', 'bot-a', 2), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('corrupt publication journal fails closed instead of generating a new randomId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-journal-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const key = crypto.createHash('sha256').update('broken', 'utf8').digest('hex');
    await fs.writeFile(path.join(dir, key + '.publication.json'), '{invalid');
    await assert.rejects(() => journal.load('broken'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('cleanup removes only stale atomic temp files and preserves journals/checkpoints', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-persistence-cleanup-'));
  try {
    const journalDir = path.join(dir, 'journal');
    const partsDir = path.join(dir, 'parts');
    await fs.mkdir(journalDir, { recursive: true });
    await fs.mkdir(partsDir, { recursive: true });
    const journal = new UploadPublicationJournal(journalDir, () => Date.now());
    const parts = new UploadPartCheckpointStore(partsDir, { now: () => Date.now(), keyProvider: testKeyProvider() });
    const pending = await journal.prepare('must-survive', 'primary', '123');
    await journal.confirm(pending, 321);
    const checkpoint = { v: 2, fileId: 'keep-me', totalParts: 1, partBytes: 512, completedParts: [0], contentSha256: 'b'.repeat(64), updatedAt: Date.now() };
    await parts.save(checkpoint);
    const journalTemp = path.join(journalDir, 'a'.repeat(64) + '.publication.json.123.abcd.tmp');
    const partTemp = path.join(partsDir, 'b'.repeat(64) + '.part-cp.json.123.abcd.tmp');
    await fs.writeFile(journalTemp, 'partial');
    await fs.writeFile(partTemp, 'partial');
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(journalTemp, old, old);
    await fs.utimes(partTemp, old, old);
    assert.equal(await journal.cleanupStaleTemporaryFiles(), 1);
    assert.equal(await parts.cleanupStaleTemporaryFiles(), 1);
    assert.equal(await fs.stat(journalTemp).then(() => true, () => false), false);
    assert.equal(await fs.stat(partTemp).then(() => true, () => false), false);
    assert.equal((await journal.load('must-survive')).msgId, 321);
    assert.deepEqual((await parts.load('keep-me')).completedParts, [0]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconciliação só confirma journal quando checkpoint WebDAV prova fileId/partIndex/msgId exatos', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-reconcile-'));
  try {
    const journal = new UploadPublicationJournal(path.join(dir, 'publications'));
    const checkpoints = new UploadCheckpointStore(path.join(dir, 'webdav'));
    const operationId = 'file-abc:part:2';
    const pending = await journal.prepare(operationId, 'primary', '987');
    await journal.confirm(pending, 654);
    const checkpoint = {
      v: 1,
      reqPath: '/docs/file.bin',
      totalPlain: 100,
      partSizeMib: 1,
      contentSha256: 'a'.repeat(64),
      fileId: 'file-abc',
      wrappedKey: { v: 1, iv: 'iv', tag: 'tag', ct: 'cipher' },
      ref: null,
      parts: [{ partIndex: 2, msgId: 654, plainSize: 40, encSize: 56 }],
    };
    await checkpoints.save(checkpoint);
    const persisted = await checkpoints.listAll();
    assert.equal(persisted.length, 1);
    const removed = [];
    const result = await reconcileConfirmedPublications({
      listConfirmedPublications: () => journal.listConfirmed().then((items) => items.map(({ operationId: id, msgId }) => ({ operationId: id, msgId }))),
      completePublication: async (id) => { removed.push(id); await journal.acknowledge(id); },
    }, persisted);
    assert.deepEqual(result, { inspected: 1, acknowledged: 1, unmatched: 0, failed: 0, invalidOperation: 0, ambiguousEvidence: 0, missingEvidence: 0 });
    assert.deepEqual(removed, [operationId]);
    assert.equal(await journal.load(operationId), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconciliação preserva journals quando msgId/fileId não coincidem ou evidência é ambígua', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-reconcile-safe-'));
  try {
    const journal = new UploadPublicationJournal(path.join(dir, 'publications'));
    const records = [];
    for (const [id, msgId] of [['file-a:part:0', 100], ['file-b:part:1', 200], ['not-a-put-operation', 300]]) {
      const pending = await journal.prepare(id, 'primary', String(msgId));
      await journal.confirm(pending, msgId);
      records.push({ operationId: id, msgId });
    }
    const checkpoint = (fileId, partIndex, msgId, reqPath) => ({
      v: 1, reqPath, totalPlain: 1, partSizeMib: 1, contentSha256: 'b'.repeat(64), fileId,
      wrappedKey: { v: 1, iv: 'iv', tag: 'tag', ct: 'cipher' }, ref: null,
      parts: [{ partIndex, msgId, plainSize: 1, encSize: 17 }],
    });
    const removed = [];
    const result = await reconcileConfirmedPublications({
      listConfirmedPublications: async () => records,
      completePublication: async (id) => { removed.push(id); },
    }, [
      checkpoint('file-a', 0, 999, '/wrong-msg'),
      checkpoint('file-b', 1, 200, '/match-one'),
      checkpoint('file-b', 1, 200, '/match-two'),
    ]);
    assert.deepEqual(result, { inspected: 3, acknowledged: 0, unmatched: 3, failed: 0, invalidOperation: 1, ambiguousEvidence: 1, missingEvidence: 1 });
    assert.deepEqual(removed, []);
    assert.equal((await journal.listConfirmed()).length, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconciliação também usa o índice durável quando checkpoint WebDAV já foi removido', async () => {
  const removed = [];
  const result = await reconcileConfirmedPublications({
    listConfirmedPublications: async () => [{ operationId: 'file-indexed:part:2', msgId: 903 }],
    completePublication: async (id) => { removed.push(id); },
  }, [], [
    { type: 'file', fileId: 'file-indexed', parts: [{ msgId: 901 }, { msgId: 902 }, { msgId: 903 }] },
  ]);
  assert.deepEqual(result, { inspected: 1, acknowledged: 1, unmatched: 0, failed: 0, invalidOperation: 0, ambiguousEvidence: 0, missingEvidence: 0 });
  assert.deepEqual(removed, ['file-indexed:part:2']);
});

test('journal rejects invalid randomIds, non-finite updatedAt, and conflicting msgId reconfirmation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-validation-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    for (const badId of ['0', '-5', 'abc', (1n << 63n).toString()]) {
      await assert.rejects(() => journal.prepare(`bad-${badId}`, 'primary', badId), /randomId/);
    }
    const key = crypto.createHash('sha256').update('bad-updated-at', 'utf8').digest('hex');
    await fs.writeFile(path.join(dir, `${key}.publication.json`), JSON.stringify({
      v: 1, operationId: 'bad-updated-at', randomId: '42', ownerId: 'primary',
      ownerFingerprint: 'a'.repeat(64), peerFingerprint: 'b'.repeat(64), state: 'pending', updatedAt: null,
    }));
    await assert.rejects(() => journal.load('bad-updated-at'), /inválido/);

    const pending = await journal.prepare('reconfirm-op', 'primary', '77');
    const confirmed = await journal.confirm(pending, 101);
    const same = await journal.confirm(confirmed, 101);
    assert.equal(same.msgId, 101);
    await assert.rejects(() => journal.confirm(pending, 202), /msgId diferente/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('uploadFile generates positive 63-bit randomId, tolerates ::dckeys rotation, rejects mismatched randomId, and updates partCheckpoint on bot fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-fallback-'));
  try {
    const filePath = path.join(dir, 'big.bin');
    await fs.writeFile(filePath, Buffer.alloc(16, 1));
    const journalDir = path.join(dir, 'journal');
    const journal = new UploadPublicationJournal(journalDir);
    const { TelegramStorage } = require('../src/telegram');
    const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {}, publicationJournalDir: journalDir });
    storage.client = { session: { dcId: 2, save: () => 'primary-base::dckeys:rotated-1' } };
    const peerFingerprint = crypto.createHash('sha256').update('className=|channelId=|chatId=|userId=|accessHash=', 'utf8').digest('hex');
    const ownerFingerprint = crypto.createHash('sha256').update('primary:primary:primary-base', 'utf8').digest('hex');
    await journal.prepare('dckeys-op', 'primary', '555', ownerFingerprint, peerFingerprint);
    const primaryOwner = { id: 'primary', name: 'Principal', isPrimary: true, client: { session: { dcId: 2 } }, pool: { laneCount: 1 } };
    storage._botPoolFor = () => ({
      acquireEntry: async () => primaryOwner,
      releaseEntry: () => {},
      primaryEntry: () => primaryOwner,
      acquirePrimaryEntry: () => primaryOwner,
      disableBot: () => {},
    });
    storage._tryParallelUpload = async () => ({ id: 'primary-file-id', size: 16 });
    storage._sendMedia = async () => ({ id: 888 });
    await assert.rejects(
      () => storage.uploadFile(filePath, 'big.bin', '', undefined, undefined, undefined, undefined, '999', undefined, undefined, undefined, 'dckeys-op'),
      /randomId explícito diverge/,
    );
    const dckeysRes = await storage.uploadFile(filePath, 'big.bin', '', undefined, undefined, undefined, undefined, '555', undefined, undefined, undefined, 'dckeys-op');
    assert.deepEqual(dckeysRes, { msgId: 888, size: 16 });

    const removedCheckpoints = [];
    storage._partCheckpointStore = {
      shouldTrack: () => true,
      remove: async (fileId, ownerId, dcId) => { removedCheckpoints.push({ fileId, ownerId, dcId }); },
    };
    const botOwner = { id: 'bot-1', name: 'Bot 1', token: 'tok', isPrimary: false, client: { session: { dcId: 4 } }, pool: { laneCount: 1 } };
    storage._botSessionManagerFor = () => ({ getOrCreateSession: async () => ({}), resolvePeerForBot: async () => ({}) });
    let botDisabled = false;
    const replacementBot = { id: 'bot-2', name: 'Bot 2', token: 'tok-2', isPrimary: false, client: { session: { dcId: 5 } }, pool: { laneCount: 1 } };
    storage._botPoolFor = () => ({
      acquireEntry: async () => botDisabled ? replacementBot : botOwner,
      releaseEntry: () => {},
      primaryEntry: () => primaryOwner,
      acquirePrimaryEntry: () => primaryOwner,
      disableBot: () => { botDisabled = true; },
    });
    let parallelCalls = 0;
    storage._tryParallelUpload = async (_lp, _sz, _n, _op, _st, _ic, _wip, owner) => {
      parallelCalls += 1;
      return { id: owner.isPrimary ? 'primary-handle' : 'bot-handle', size: 16 };
    };
    let sendCalls = 0;
    let recordedRandomId = null;
    storage._sendMedia = async (_peer, _handle, _cap, _ic, _wip, owner, _op, randomId) => {
      sendCalls += 1;
      recordedRandomId = randomId;
      if (owner.id === 'bot-1') throw Object.assign(new Error('CHAT_ADMIN_REQUIRED'), { errorMessage: 'CHAT_ADMIN_REQUIRED' });
      return { id: 901 };
    };
    const fallbackRes = await storage.uploadFile(filePath, 'big.bin', '', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'fallback-op');
    assert.equal(fallbackRes.msgId, 901);
    assert.equal(parallelCalls, 2);
    assert.equal(sendCalls, 2);
    assert.match(recordedRandomId, /^[1-9][0-9]*$/);
    assert.ok(BigInt(recordedRandomId) < (1n << 63n));
    assert.deepEqual(removedCheckpoints, [{ fileId: 'bot-handle', ownerId: 'bot-1', dcId: 4 }]);
    const stored = await journal.load('fallback-op');
    assert.equal(stored.ownerId, 'bot-2');
    assert.deepEqual(stored.partCheckpoint, { fileId: 'bot-handle', ownerId: 'bot-2', dcId: 5 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('reconciliação usa partIndex explícito quando array de partes não é denso', async () => {
  const removed = [];
  const result = await reconcileConfirmedPublications({
    listConfirmedPublications: async () => [{ operationId: 'file-sparse:part:3', msgId: 404 }],
    completePublication: async (id) => { removed.push(id); },
  }, [], [
    { type: 'file', fileId: 'file-sparse', parts: [{ partIndex: 3, msgId: 404 }] },
  ]);
  assert.equal(result.acknowledged, 1);
  assert.deepEqual(removed, ['file-sparse:part:3']);
});

test('changeOwner é single-flight por operação e persiste apenas uma migração concorrente', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-publication-owner-flight-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const prepared = await journal.prepare('operation-owner-flight', 'bot-a', '123456789');
    await journal.attachPartCheckpoint(prepared, { fileId: 'file-a', ownerId: 'bot-a', dcId: 2 });
    const record = await journal.load('operation-owner-flight');
    const [first, second] = await Promise.all([
      journal.changeOwner(record, 'bot-b'),
      journal.changeOwner(record, 'bot-c'),
    ]);
    assert.equal(first.ownerId, 'bot-b');
    assert.equal(second.ownerId, 'bot-b');
    assert.equal(first.ownerFingerprint, second.ownerFingerprint);
    assert.equal(first.partCheckpoint, undefined);
    const persisted = await journal.load('operation-owner-flight');
    assert.equal(persisted.ownerId, 'bot-b');
    assert.equal(persisted.partCheckpoint, undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
