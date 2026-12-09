'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runBackupNow } = require('../src/engine/engine-ops');

test('runBackupNow verifica pos-publish e mescla indice de outro escritor em vez de sobrescrever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-backup-cas-'));
  const otherJson = { rev: 9, nodes: [{ path: '/other.txt', type: 'file', size: 3, mtime: 50, parts: [] }], meta: {} };
  const calls = { backup: 0, writeBase: [], applyRemote: [], log: [] };
  let latest = { msgId: 100, data: { rev: 8, nodes: [], meta: {} } };
  const engine = {
    _serial: (fn) => fn(),
    _backupTimer: null,
    _backingUp: false,
    _vaultEpoch: 1,
    _masterKey: Buffer.alloc(32, 3),
    dataDir: dir,
    config: { lastBackupMsgId: 100 },
    index: { toJSON: () => ({ rev: 4, nodes: [{ path: '/mine.txt', type: 'file', size: 5, mtime: 10, parts: [] }], meta: {} }) },
    tg: {
      peer: {},
      async findLatestIndex(knownMsgId) {
        if (knownMsgId && knownMsgId === latest.msgId) return { msgId: latest.msgId, same: true };
        return { msgId: latest.msgId, data: latest.data };
      },
      async backupIndex() {
        calls.backup++;
        // Outro escritor entrou entre o backup e a verificacao pos-publish.
        latest = { msgId: 102, data: otherJson };
        return 101;
      },
    },
    async _syncBeforeBackup() { return true; },
    saveConfig() {},
    log: (...args) => calls.log.push(args.join(' ')),
    syncCoordinator: {
      writeBase(json) { calls.writeBase.push(json); },
      applyRemote(remote) { calls.applyRemote.push(remote); },
    },
  };
  try {
    await runBackupNow(engine);
    assert.equal(calls.backup, 1);
    assert.equal(calls.applyRemote.length, 1, 'indice do outro escritor deve ser mesclado, nao ignorado');
    assert.equal(calls.applyRemote[0].msgId, 102);
    assert.equal(calls.writeBase.length, 0, 'base local nao pode ser o json stale como se fosse o remoto');
    assert.ok(calls.log.some((line) => /conflito/i.test(line)), 'conflito deve ser exposto no log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
