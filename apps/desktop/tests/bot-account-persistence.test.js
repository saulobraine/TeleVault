'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OptionsManager } = require('../src/engine/options-manager');

function makeManager(config) {
  let current = config;
  const applied = [];
  const manager = new OptionsManager({
    dataDir: 'unused',
    getConfig: () => current,
    saveConfig: (next) => { current = next; },
    getServer: () => null,
    getMounter: () => ({ cacheDir: 'unused', letter: '' }),
    getStatus: () => 'desconectado',
    getVaultStatus: () => 'bloqueado',
    hasApi: () => false,
    setMiniaturas: () => {},
    setBots: (bots) => applied.push(bots),
    mount: async () => {},
    unmount: async () => {},
    startServer: async () => {},
    emit: () => {},
    log: () => {},
  });
  return { manager, getConfig: () => current, applied };
}

test('contas antigas sem enabled permanecem habilitadas e a interface recebe estado sanitizado', () => {
  const { manager } = makeManager({ bots: [{ id: 'bot-a', name: 'Bot A', token: '111:SECRET' }] });
  const options = manager.read();
  assert.equal(options.bots[0].enabled, true);
  assert.equal(options.bots[0].tokenMasked.includes('SECRET'), false);
});

test('desativação manual é persistida com motivo e não se perde em salvamento posterior', async () => {
  const { manager, getConfig, applied } = makeManager({
    bots: [{ id: 'bot-a', name: 'Bot A', token: '111:SECRET', enabled: true }],
  });
  const saved = await manager.apply({ bots: [{ id: 'bot-a', name: 'Bot A', token: '', enabled: false }] });
  assert.equal(getConfig().bots[0].enabled, false);
  assert.equal(getConfig().bots[0].disabledSource, 'manual');
  assert.equal(getConfig().bots[0].disabledReason, 'Desativada manualmente');
  assert.equal(saved.bots[0].enabled, false);
  await manager.apply({ autoMount: false });
  assert.equal(getConfig().bots[0].enabled, false);
  assert.equal(applied.at(-1)[0].enabled, false);
});

test('reativação explícita limpa a desativação anterior e mantém o ID estável', async () => {
  const { manager, getConfig } = makeManager({
    bots: [{ id: 'bot-stable', name: 'Bot A', token: '111:SECRET', enabled: false, disabledReason: 'token inválido', disabledSource: 'automatic', disabledAt: 100 }],
  });
  await manager.apply({ bots: [{ id: 'bot-stable', name: 'Bot A', token: '', enabled: true }] });
  assert.equal(getConfig().bots[0].id, 'bot-stable');
  assert.equal(getConfig().bots[0].enabled, true);
  assert.equal(getConfig().bots[0].disabledReason, undefined);
  assert.equal(getConfig().bots[0].disabledSource, undefined);
});
