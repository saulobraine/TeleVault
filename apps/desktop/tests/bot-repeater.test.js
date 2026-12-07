'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { BotPool } = require('../src/telegram/bot-pool');
const { OptionsManager } = require('../src/engine/options-manager');

test('BotPool carrega name em cada entry e exibe o nome nos logs de FLOOD_WAIT', () => {
  const logs = [];
  const fakePrimaryPool = { laneCount: 2, notifySuccess() {}, notifyFlood() {} };
  const pool = new BotPool({
    primaryPool: fakePrimaryPool,
    bots: [
      { id: 'bot-a', name: 'Acelerador Alpha', token: '111:AAA' },
      { id: 'bot-b', name: '', token: '222:BBB' },
    ],
    createBotPool: () => ({ laneCount: 2, notifySuccess() {}, notifyFlood() {} }),
    log: (msg) => logs.push(msg),
  });

  const entries = pool.entries();
  assert.equal(entries[0].name, 'Acelerador Alpha');
  assert.equal(entries[1].name, 'Bot 2');
  assert.equal(entries[2].name, 'Principal');

  pool.reportFlood('bot-a', 5);
  assert.match(logs[0], /Acelerador Alpha/);
});

test('OptionsManager migra botTokens legado, preserva tokens por id ao renomear/adicionar e nao vaza raw token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-bots-mgr-'));
  let cfg = { botTokens: ['111111:SECRET_ONE_9999'] };
  const propagated = [];
  const manager = new OptionsManager({
    dataDir: dir,
    getConfig: () => cfg,
    saveConfig: (next) => { cfg = next; },
    getServer: () => null,
    getMounter: () => ({ cacheDir: path.join(dir, 'cache'), letter: null, mode: null }),
    getStatus: () => 'desconectado',
    getVaultStatus: () => 'desbloqueado',
    hasApi: () => true,
    setMiniaturas: () => {},
    setBots: (bots) => propagated.push(bots),
    mount: async () => {},
    unmount: async () => {},
    startServer: async () => {},
    emit: () => {},
    log: () => {},
  });

  const initial = manager.read();
  assert.equal(initial.bots.length, 1);
  assert.equal(initial.bots[0].name, 'Bot 1');
  assert.equal(initial.bots[0].hasToken, true);
  assert.equal(initial.bots[0].tokenMasked.includes('SECRET_ONE'), false);
  assert.equal('token' in initial.bots[0], false);

  const bot1Id = initial.bots[0].id;
  // Rename bot-1 with empty token (must preserve existing token!) and add bot-2
  const updated = await manager.apply({
    bots: [
      { id: bot1Id, name: 'Bot Principal 1', token: '' },
      { id: 'bot-2', name: 'Bot Turbo 2', token: '222222:SECRET_TWO_8888' },
    ],
  });

  assert.equal(updated.bots.length, 2);
  assert.equal(updated.bots[0].name, 'Bot Principal 1');
  assert.equal(updated.bots[0].hasToken, true);
  assert.equal(updated.bots[1].name, 'Bot Turbo 2');
  assert.equal(cfg.bots.length, 2);
  assert.equal(cfg.bots[0].token, '111111:SECRET_ONE_9999');
  assert.equal(cfg.bots[1].token, '222222:SECRET_TWO_8888');
  assert.equal(propagated.at(-1).length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('TransfersRenderers exibe Conta Principal sem prefixo Bot para Principal e Bot: <nome> para bots reais', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-renderers.js'), 'utf8');
  const sandbox = {
    TeleVaultUI: {
      Formatters: { bytes: (n) => `${n} B`, speed: (n) => `${n} B/s`, eta: () => '1s' },
      Icons: { play: () => '', pause: () => '', stop: () => '', upload: () => '', download: () => '', folder: () => '', file: () => '' },
    },
  };
  vm.runInNewContext(src, sandbox);

  const { formatWorkerBadgeLabel } = sandbox.TeleVaultUI;
  assert.equal(typeof formatWorkerBadgeLabel, 'function');
  assert.equal(formatWorkerBadgeLabel('Principal'), 'Conta Principal');
  assert.equal(formatWorkerBadgeLabel('principal'), 'Conta Principal');
  assert.equal(formatWorkerBadgeLabel('  PRINCIPAL  '), 'Conta Principal');
  assert.equal(formatWorkerBadgeLabel('Acelerador Alpha'), 'Bot: Acelerador Alpha');
  assert.equal(formatWorkerBadgeLabel(''), '');
  assert.equal(formatWorkerBadgeLabel(null), '');
});
