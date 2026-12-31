'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { UploadPublicationJournal } = require('../src/telegram/upload-publication-journal');
const { resolveUploadOwnerAndPublication } = require('../src/telegram/upload');

const hash = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

test('credencial inválida antes da primeira parte escolhe outra conta e prepara journal com novo owner', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-owner-invalid-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const peerFingerprint = hash('className=|channelId=|chatId=|userId=|accessHash=');
    const primary = { id: 'primary', name: 'Principal', token: '', isPrimary: true, pool: {} };
    const botPool = {
      async acquireEntry(id) {
        if (id === 'bot-invalid') throw Object.assign(new Error('BOT_TOKEN_INVALID'), { errorMessage: 'BOT_TOKEN_INVALID' });
        return primary;
      },
      releaseEntry() {},
    };
    const storage = { client: { session: { save: () => 'primary-session' } } };
    const result = await resolveUploadOwnerAndPublication(storage, () => botPool, journal, 'new-operation', peerFingerprint, 'bot-invalid', undefined, undefined);
    assert.equal(result.owner.id, 'primary');
    assert.equal(result.publication.ownerId, 'primary');
    assert.equal(result.publication.publicationStatus, 'prepared');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('publicação pendente migra de owner desativado e remove checkpoint antigo preservando randomId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tv-owner-migration-'));
  try {
    const journal = new UploadPublicationJournal(dir);
    const peerFingerprint = hash('className=|channelId=|chatId=|userId=|accessHash=');
    const oldFingerprint = hash('bot:bot-a:111:AAA');
    const prepared = await journal.prepare('operation-1', 'bot-a', '123456789', oldFingerprint, peerFingerprint);
    const withCheckpoint = await journal.attachPartCheckpoint(prepared, { fileId: 'file-1', ownerId: 'bot-a', dcId: 2 });
    const removed = [];
    const primary = { id: 'primary', name: 'Principal', token: '', isPrimary: true, pool: {} };
    const botPool = {
      async acquireEntry(id) {
        if (id === 'bot-a') throw Object.assign(new Error('owner unavailable'), { code: 'EUPLOADOWNERUNAVAILABLE' });
        return primary;
      },
      releaseEntry() {},
    };
    const storage = {
      client: { session: { save: () => 'primary-session' } },
      _partCheckpointStore: { remove: async (...args) => { removed.push(args); } },
    };
    const result = await resolveUploadOwnerAndPublication(storage, () => botPool, journal, 'operation-1', peerFingerprint, undefined, undefined, undefined);
    assert.equal(result.owner.id, 'primary');
    assert.equal(result.publication.ownerId, 'primary');
    assert.equal(result.publication.randomId, withCheckpoint.randomId);
    assert.equal(result.publication.partCheckpoint, undefined);
    assert.equal(removed.length, 1);
    assert.equal(removed[0][0], 'file-1');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
