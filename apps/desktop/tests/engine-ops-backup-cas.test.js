'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runBackupNow } = require('../src/engine/engine-ops');

test('runBackupNow preserva o índice anterior quando a publicação nova não pode ser confirmada', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-backup-unconfirmed-'));
  const calls = { deleted: [], writeBase: [], saved: 0, log: [] };
  const engine = {
    _serial: (fn) => fn(),
    _backupTimer: null,
    _backingUp: false,
    _vaultEpoch: 1,
    _masterKey: Buffer.alloc(32, 4),
    dataDir: dir,
    config: { lastBackupMsgId: 100 },
    index: { toJSON: () => ({ rev: 4, nodes: [], meta: {} }), revision: () => 4 },
    tg: {
      peer: {},
      async backupIndex(_json, _tmp, _key, oldMsgId, options) {
        assert.equal(oldMsgId, 100);
        assert.deepEqual(options, { deferPreviousDelete: true });
        return 101;
      },
      async findLatestIndex() { return null; },
      async deleteMessages(ids) { calls.deleted.push(ids); },
    },
    async _syncBeforeBackup() { return true; },
    saveConfig() { calls.saved++; },
    log: (...args) => calls.log.push(args.join(' ')),
    syncCoordinator: {
      writeBase(json) { calls.writeBase.push(json); },
      applyRemote() {},
    },
  };
  try {
    await runBackupNow(engine);
    assert.equal(engine.config.lastBackupMsgId, 100, 'checkpoint anterior não avança sem read-after-write');
    assert.equal(calls.saved, 0, 'config não é persistida como se o novo índice estivesse confirmado');
    assert.deepEqual(calls.deleted, [], 'índice remoto anterior permanece intacto');
    assert.equal(calls.writeBase.length, 0, 'base local não avança sem confirmação remota');
    assert.ok(calls.log.some((line) => /checkpoint e índice anterior preservados/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
  fake._backupWatchdogFired = false;
  fake._backingUp = false;
  fake.index = { rev: 1, revision: function () { return this.rev; } };
  fake.config = { lastBackupMsgId: 100 };
  fake.dataDir = require('node:os').tmpdir();
  fake.backupCalls = 0;
  fake.backupNow = async () => { fake.backupCalls++; };
  fake.log = () => {};
  return fake;
}

test('persistencia final: lote drena e o salvamento sai em tempo limitado mesmo com changed() residual', async () => {
  const engine = scheduleHarness();
  // Harness backupNow stub counts calls but does not persist (lastBackupMsgId
  // unchanged) — by the new contract that is a SKIP, so pending must be
  // REARMED, not cleared. Assert exactly that regime here; the persisted
  // path is proven by the 'teto vence e persiste' test below.
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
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
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logs.some((l) => /\[backup\] scheduled cause=ceiling persisted=false/.test(l)), `resultado nomeado: ${JSON.stringify(logs)}`);
  assert.notEqual(engine._backupPendingSince, null, 'skip nao-limpante: pendencia mantida e rearmada');
  assert.ok(engine._backupDeadlineTimer || engine._backupTimer, 'retry rearmado apos skip');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupPendingSince = null;
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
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
  await new Promise((r) => setTimeout(r, 10));
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
  void BACKUP_MAX_DEFER_MS;
  void Engine;
});

test('teto vence com peer ausente: skip nomeado no log e pendencia REARMADA (nao esquecida)', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine.config = { lastBackupMsgId: 100 };
  engine.index = { rev: 7, revision: function () { return this.rev; } };
  // runBackupNow real path via Engine prototype with no tg/peer:
  // _runScheduledBackup must name the skip and re-arm instead of forgetting.
  engine.backupNow = async function () {
    const { runBackupNow } = require('../src/engine/engine-ops.js');
    return runBackupNow(this);
  };
  engine.tg = null;
  Object.defineProperty(engine, '_masterKey', { value: Buffer.alloc(32, 1), writable: true, configurable: true });
  engine._serial = (fn) => fn();
  engine._scheduleBackup();
  assert.ok(engine._backupDeadlineTimer, 'teto armado');
  engine._runScheduledBackup('ceiling');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(logs.some((l) => /Backup pulado: peer\/masterKey ausentes/.test(l)), `skip nomeado esperado: ${JSON.stringify(logs)}`);
  assert.ok(logs.some((l) => /\[backup\] scheduled cause=ceiling persisted=false/.test(l)), 'resultado nomeado');
  assert.notEqual(engine._backupPendingSince, null, 'pendencia mantida apos skip');
  assert.ok(engine._backupDeadlineTimer || engine._backupTimer, 'retry rearmado');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
});

test('teto vence e persiste: sucesso nomeado limpa a pendencia sem rearme', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine.dataDir = require('node:os').tmpdir();
  engine.config = { lastBackupMsgId: 100 };
  engine.index = { rev: 9, revision: function () { return this.rev; }, toJSON: () => ({ rev: 9, nodes: [], meta: {} }) };
  const deleted = [];
  engine.tg = {
    peer: {},
    async backupIndex() { return 101; },
    async findLatestIndex(id) { return { msgId: id, same: true }; },
    async deleteMessages(ids) { deleted.push(ids); },
  };
  Object.defineProperty(engine, '_masterKey', { value: Buffer.alloc(32, 2), writable: true, configurable: true });
  Object.defineProperty(engine, '_vaultEpoch', { value: 1, writable: true, configurable: true });
  engine._serial = (fn) => fn();
  engine._syncBeforeBackup = async () => true;
  engine.saveConfig = () => {};
  engine.syncCoordinator = { writeBase: () => {}, applyRemote: () => {} };
  engine.backupNow = function () {
    const { runBackupNow } = require('../src/engine/engine-ops.js');
    return runBackupNow(engine);
  };
  engine._scheduleBackup();
  engine._runScheduledBackup('ceiling');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(logs.some((l) => /Índice salvo/.test(l)), `salvamento nomeado: ${JSON.stringify(logs)}`);
  assert.ok(logs.some((l) => /persisted=true/.test(l)), 'persistido nomeado');
  assert.deepEqual(deleted, [[100]], 'índice anterior só é removido após confirmação do novo ID');
  assert.equal(engine._backupPendingSince, null, 'pendencia limpa apos salvar');
});

test('persistencia continua: changed() residual NUNCA rearma o teto (janela absoluta da 1a pendencia)', async () => {
  const engine = scheduleHarness();
  engine._scheduleBackup();
  const firstDeadline = engine._backupDeadlineTimer;
  assert.ok(firstDeadline, 'teto armado na 1a pendencia');
  const armedAt = engine._backupPendingSince;
  assert.ok(armedAt, 'pendencia registrada');
  // Residual trickle: many later changes must NOT move the ceiling.
  for (let i = 0; i < 20; i++) engine._scheduleBackup();
  assert.equal(engine._backupDeadlineTimer, firstDeadline, 'timer do teto e o MESMO objeto (nunca rearmado)');
  assert.equal(engine._backupPendingSince, armedAt, 'origem da pendencia imutavel sob residual');
  assert.equal(engine.backupCalls, 0, 'debounce quieto ainda protege a rajada');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
});

test('teto dispara nomeado SINCRONO no dispatch (antes da fila serial resolver)', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine.config = { lastBackupMsgId: 100 };
  engine.index = { rev: 11, revision: function () { return this.rev; } };
  let releaseBackup;
  engine.backupNow = () => new Promise((resolve) => { releaseBackup = resolve; });
  engine._scheduleBackup();
  engine._runScheduledBackup('ceiling');
  // Dispatch line must exist immediately, before backupNow resolves.
  assert.ok(logs.some((l) => /\[backup\] dispatch cause=ceiling rev=11/.test(l)), `dispatch nomeado sincrono: ${JSON.stringify(logs)}`);
  releaseBackup();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logs.some((l) => /\[backup\] scheduled cause=ceiling persisted=false/.test(l)), 'skip nomeado apos release');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
});

test('armado nomeado: 1a pendencia loga armed uma vez; residual nao rearma nem reloga', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine._scheduleBackup();
  assert.equal(logs.filter((l) => /\[backup\] armed /.test(l)).length, 1, 'armado logado na 1a pendencia');
  assert.match(logs.find((l) => /armed/.test(l)), /rev=\d+ pendingSince=\d+ deadlineMs=300000/);
  for (let i = 0; i < 10; i++) engine._scheduleBackup();
  assert.equal(logs.filter((l) => /\[backup\] armed /.test(l)).length, 1, 'residual nao reloga nem rearma');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
});

test('regime continuo: pending vencido dispara no proximo changed() (cause=ceiling) sem depender do timer', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine.config = { lastBackupMsgId: 100 };
  engine.index = { rev: 21, revision: function () { return this.rev; } };
  engine._scheduleBackup();
  assert.ok(logs.some((l) => /\[backup\] armed rev=21/.test(l)), 'armado nomeado na 1a pendencia');
  // Simulate timer starvation: pending is 6min old, deadline timer never fired.
  engine._backupPendingSince = Date.now() - (BACKUP_MAX_DEFER_MS + 60000);
  engine._scheduleBackup();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logs.some((l) => /\[backup\] dispatch cause=ceiling/.test(l)), `dispatch overdue nomeado: ${JSON.stringify(logs)}`);
  assert.equal(engine.backupCalls, 1, 'salvamento disparado no changed pos-vencimento');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
});

test('flatline: conclusao DURANTE o backup rearma nomeado mesmo com pending limpo no meio (dreno completo persiste)', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine.config = { lastBackupMsgId: 100 };
  engine.index = { rev: 20557, revision: function () { return this.rev; } };
  let releaseBackup;
  let saved = false;
  engine.backupNow = () => new Promise((resolve) => { releaseBackup = resolve; });
  engine._scheduleBackup();
  engine._runScheduledBackup('quiet');
  assert.ok(logs.some((l) => /\[backup\] dispatch cause=quiet rev=20557/.test(l)), 'dispatch nomeado');
  // Conclusions land WHILE backup runs (rev advances past pendingRev) and a
  // residual path clears pending in between — the flatline shape.
  engine.index.rev = 20559;
  engine._backupPendingSince = null;
  // Backup resolves having persisted the OLD rev only.
  engine.config.lastBackupMsgId = 555;
  releaseBackup();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logs.some((l) => /\[backup\] scheduled cause=quiet persisted=true/.test(l)), 'resolve nomeado');
  assert.ok(logs.some((l) => /\[backup\] rearmed-after-dispatch/.test(l)), `rearme nomeado apos dispatch: ${JSON.stringify(logs)}`);
  assert.notEqual(engine._backupPendingSince, null, 'novas conclusoes ficam pendentes e armadas');
  assert.ok(engine._backupDeadlineTimer || engine._backupTimer, 'timers rearmados');
  if (engine._backupTimer) clearTimeout(engine._backupTimer);
  if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
  void saved;
});

test('flatline2: mudanca durante o dispatch NAO tem timer novo limpo pelo settle (timers frescos sobrevivem)', async () => {
  const engine = scheduleHarness();
  const logs = [];
  engine.log = (...args) => logs.push(args.join(' '));
  engine.config = { lastBackupMsgId: 100 };
  engine.index = { rev: 20564, revision: function () { return this.rev; } };
  let releaseBackup;
  engine.backupNow = () => new Promise((resolve) => { releaseBackup = resolve; });
  engine._scheduleBackup();
  engine._runScheduledBackup('quiet');
  // Residual conclusion DURING the backup: pending was consumed by the
  // dispatch above (still non-null until settle) — the fresh timers this
  // changed() arms are the QUIET one (deadline belongs to the in-flight
  // window). Simulate the residual arriving as a fresh pending window by
  // clearing pending first, as a settle-side reset would leave it.
  engine.index.rev = 20565;
  engine._backupPendingSince = null;
  engine._scheduleBackup();
  const freshDeadline = engine._backupDeadlineTimer;
  const freshQuiet = engine._backupTimer;
  assert.ok(freshDeadline && freshQuiet, 'residual arma timers frescos');
  assert.ok(logs.some((l) => /\[backup\] armed rev=20565/.test(l)), 'armado residual nomeado');
  // Settle: persisted the OLD rev; new rev must rearm WITHOUT killing fresh timers.
  engine.config.lastBackupMsgId = 777;
  releaseBackup();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logs.some((l) => /rearmed-after-dispatch/.test(l)), `rearme nomeado: ${JSON.stringify(logs)}`);
  assert.equal(engine._backupDeadlineTimer, freshDeadline, 'timer fresco do deadline SOBREVIVE ao settle');
  assert.equal(engine._backupTimer, freshQuiet, 'timer fresco do quieto SOBREVIVE ao settle');
  assert.notEqual(engine._backupPendingSince, null, 'pendencia da conclusao residual mantida');
  clearTimeout(freshQuiet);
  clearTimeout(freshDeadline);
  engine._backupTimer = null;
  engine._backupDeadlineTimer = null;
  engine._backupPendingSince = null;
});

// P3 (re-review Watchtower): a liberacao das partes antigas (ITEM 2) só pode
// acontecer quando a publicacao do indice foi CONFIRMADA pela releitura remota.
async function runBackupWithVerify(verifyResult) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-backup-confirm-'));
  const calls = { confirm: 0, logs: [] };
  const engine = {
    _serial: (fn) => fn(),
    _backupTimer: null,
    _backingUp: false,
    _vaultEpoch: 1,
    _masterKey: Buffer.alloc(32, 3),
    dataDir: dir,
    config: { lastBackupMsgId: 100 },
    index: { toJSON: () => ({ rev: 4, nodes: [], meta: {} }), revision: () => 4 },
    tg: {
      peer: {},
      async backupIndex() { return 101; },
      async findLatestIndex() { return verifyResult; },
    },
    server: { async confirmIndexPublication() { calls.confirm++; } },
    async _syncBeforeBackup() { return true; },
    saveConfig() {},
    log: (...args) => calls.logs.push(args.join(' ')),
    syncCoordinator: { writeBase() {}, applyRemote() {} },
  };
  try {
    await runBackupNow(engine);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return calls;
}

test('publicacao nao confirmada (verify null) mantem as partes antigas retidas: nao chama confirmIndexPublication', async () => {
  const calls = await runBackupWithVerify(null);
  assert.equal(calls.confirm, 0, 'sem releitura remota confirmando o indice, nada e apagado');
  assert.ok(calls.logs.some((line) => line.includes('Publicação não confirmada')), 'motivo nomeado no log');
});

test('publicacao confirmada (verify same) libera confirmIndexPublication', async () => {
  const calls = await runBackupWithVerify({ msgId: 101, same: true });
  assert.equal(calls.confirm, 1, 'índice relido e confirmado no canal libera a deleção das partes antigas');
});

test('coalesce anterior nao limpa pendencia nem watchdog quando executeBackupPass sai cedo', async () => {
  const { runBackupNow: runBackup } = require('../src/engine/engine-ops.js');
  const scenarios = [
    {
      name: 'peer ausente',
      tg: { peer: null, _lastIndexBackupCoalesced: true },
      syncBeforeBackup: async () => { throw new Error('nao deveria chamar _syncBeforeBackup'); },
      expectedLog: /peer\/masterKey ausentes/,
    },
    {
      name: 'syncBeforeBackup false',
      tg: { peer: {}, _lastIndexBackupCoalesced: true },
      syncBeforeBackup: async () => false,
      expectedLog: /syncBeforeBackup recusou/,
    },
  ];
  for (const scenario of scenarios) {
    const engine = scheduleHarness();
    const logs = [];
    engine.log = (...args) => logs.push(args.join(' '));
    engine.config = { lastBackupMsgId: 100 };
    engine.index = { rev: 12, revision: function () { return this.rev; } };
    engine.tg = scenario.tg;
    Object.defineProperty(engine, '_masterKey', { value: Buffer.alloc(32, 7), writable: true, configurable: true });
    Object.defineProperty(engine, '_vaultEpoch', { value: 1, writable: true, configurable: true });
    engine._syncBeforeBackup = scenario.syncBeforeBackup;
    engine._serial = (fn) => fn();
    engine.backupNow = function () { return runBackup(engine); };
    engine._backupPendingSince = Date.now() - 10_000;
    engine._backupWatchdogFired = true;
    const beforePending = engine._backupPendingSince;

    engine._runScheduledBackup('ceiling');
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(engine.tg._lastIndexBackupCoalesced, false, `${scenario.name}: flag de coalesce deve ser resetada`);
    assert.equal(engine._backupPendingSince, beforePending, `${scenario.name}: pendencia nao pode ser limpa`);
    assert.equal(engine._backupWatchdogFired, true, `${scenario.name}: watchdogFired nao pode ser limpo`);
    assert.ok(logs.some((line) => scenario.expectedLog.test(line)), `${scenario.name}: motivo deve ser logado`);
    assert.ok(logs.some((line) => /coalesced=false/.test(line)), `${scenario.name}: scheduled deve registrar coalesced=false`);

    if (engine._backupTimer) clearTimeout(engine._backupTimer);
    if (engine._backupDeadlineTimer) clearTimeout(engine._backupDeadlineTimer);
    engine._backupTimer = null;
    engine._backupDeadlineTimer = null;
  }
});
