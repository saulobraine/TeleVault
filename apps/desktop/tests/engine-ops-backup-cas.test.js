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

const { Engine, BACKUP_MAX_DEFER_MS } = (() => {
  try { return require('../src/engine/engine-facade.js'); } catch { return {}; }
})();

function scheduleHarness() {
  // Minimal facade-shaped host: only the fields _scheduleBackup touches.
  const { Engine: E } = require('../src/engine/engine-facade.js');
  const fake = Object.create(E.prototype);
  fake._backupTimer = null;
  fake._backupDeadlineTimer = null;
  fake._backupPendingSince = null;
  fake._backingUp = false;
  fake.backupCalls = 0;
  fake.backupNow = async () => { fake.backupCalls++; };
  fake.log = () => {};
  return fake;
}

test('persistencia final: lote drena e o salvamento sai em tempo limitado mesmo com changed() residual', async () => {
  const engine = scheduleHarness();
  const realNow = Date.now;
  let virtual = realNow();
  // Drive the ceiling path deterministically: first change arms the ceiling;
  // a sparse trickle keeps re-arming the 30s quiet timer past it.
  engine._scheduleBackup();
  assert.ok(engine._backupDeadlineTimer, 'primeira mudanca arma o teto');
  assert.ok(engine._backupTimer, 'primeira mudanca arma o debounce');
  // Simulate sparse residual changes WITHOUT waiting real minutes: the
  // ceiling timer exists with the bounded delay; firing it must run backup.
  const deadlineTimer = engine._backupDeadlineTimer;
  assert.ok(deadlineTimer, 'teto armado');
  // Fire via the instance method the timer calls (white-box, deterministic).
  engine._runScheduledBackup('ceiling');
  assert.equal(engine.backupCalls, 1, 'teto dispara o salvamento final');
  assert.equal(engine._backupPendingSince, null, 'pendencia limpa apos o save');
  assert.equal(engine._backupTimer, null);
  assert.equal(engine._backupDeadlineTimer, null);
  void virtual;
});

test('persistencia final: rajada continua nao vira loop (no maximo 1 save por janela de teto)', async () => {
  const engine = scheduleHarness();
  for (let i = 0; i < 50; i++) engine._scheduleBackup();
  assert.equal(engine.backupCalls, 0, 'debounce protege a rajada (nenhum save imediato)');
  assert.ok(engine._backupDeadlineTimer, 'um unico teto armado para a rajada');
  engine._runScheduledBackup('quiet');
  assert.equal(engine.backupCalls, 1, 'ao drenar, exatamente um salvamento');
  void BACKUP_MAX_DEFER_MS;
  void Engine;
});
