'use strict';
// Interação save-local -> backup (§17/§18) sobre o desenho vencedor do Ember
// (teto 5min BACKUP_MAX_DEFER_MS + overdue watchdog, semântica de pending
// limpa apenas com lastBackupMsgId avançado — fusão Watchtower 10:06).
// Sob changed() contínuo as conclusões rearmam o debounce de 30s para sempre;
// o contrato é: ao cruzar o teto de 5min desde a primeira mudança pendente, o
// watchdog dispara no changed() seguinte e o backup persiste ('Índice salvo').
// O desenho vencedor não tem deadline injetável: o teste avança um relógio
// virtual sobre Date.now() (o deadline timer real de 5min nunca vence em teste;
// quem dispara é o watchdog) — regime real de conclusões a cada 400ms, assert
// intacto: backup>=1 + 'Índice salvo' sob regime contínuo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../src/engine');
// Barrel (engine.ts) re-exports only Engine; constant lives on the facade.
const { BACKUP_MAX_DEFER_MS } = require('../src/engine/engine-facade');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-save-backup-'));
  const calls = { backup: 0, log: [] };
  const engine = new Engine({ dataDir: dir, config: {} });
  engine.log = (...args) => calls.log.push(args.join(' '));
  engine._masterKey = Buffer.alloc(32, 7);
  engine._syncBeforeBackup = async () => true;
  engine.tg = {
    peer: {},
    async findLatestIndex(knownMsgId) {
      return { msgId: knownMsgId, same: true };
    },
    async backupIndex() {
      calls.backup += 1;
      return 200;
    },
  };
  engine.syncCoordinator = {
    // Real coordinator surface used by _emit/state paths.
    syncInfo: () => ({
      chats: 0, ativas: 0, sincronizadas: 0, pendentes: 0, erros: 0,
      ultimaSync: 0, sincronizando: false, marcadas: 0,
    }),
    writeBase() {},
    applyRemote() { return true; },
  };
  engine.vfsDrainer = { isDraining: false, getRemainingCount: () => 0, getCleanedCount: () => 0 };
  engine.saveConfig = () => {};
  return { dir, engine, calls };
}

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

test('changed() continuo cruzando teto 5min: watchdog dispara backup e persiste sob regime', { timeout: 60000 }, async () => {
  const { dir, engine, calls } = makeEngine();
  const realNow = Date.now;
  let virtualNow = realNow();
  // Virtual clock over Date.now(): avanca 1s virtual por volta de event loop
  // cruzando BACKUP_MAX_DEFER_MS (5min) em <0.3s reais. Timers reais (30s
  // quiet / 5min deadline) nunca vencem; o watchdog age no changed() pós-teto.
  Date.now = () => virtualNow;
  try {
    let i = 0;
    const regimeDeadline = virtualNow + BACKUP_MAX_DEFER_MS + BACKUP_MAX_DEFER_MS;
    while (virtualNow < regimeDeadline) {
      engine.index.putFile(`/part-${i}.bin`, { size: 10, parts: [], mtime: 100 + i });
      i++;
      virtualNow += 1000; // 1s virtual por conclusão (regime contínuo)
      await yieldLoop();
      if (calls.backup >= 1) break;
    }
    // backupNow resolve via _serial; dá voltas ao loop para o settle handler.
    for (let k = 0; k < 50 && calls.backup < 1; k++) await yieldLoop();
    assert.ok(calls.backup >= 1,
      `backup remoto deve disparar ao cruzar o teto sob regime continuo; backups=${calls.backup} apos ${i} conclusoes`);
    assert.ok(calls.log.some((line) => line.includes('Índice salvo')),
      "'Índice salvo no Telegram' deve aparecer após o backup sob regime");
    assert.ok(calls.log.some((line) => line.includes('[backup] dispatch cause=ceiling')),
      'disparo deve ser nomeado como ceiling (watchdog), não quiet');
  } finally {
    Date.now = realNow;
    clearTimeout(engine._backupTimer);
    clearTimeout(engine._backupDeadlineTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
