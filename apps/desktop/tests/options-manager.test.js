'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpdir } = require('node:os');
const path = require('node:path');

const { OptionsManager } = require('../src/engine/options-manager');

function createManager(status = 'conectado', initialConfig = { autoMount: false, receberPreRelease: false, atualizacaoAutomatica: true }, botPoolStatus = []) {
  const calls = { receberPreRelease: [], atualizacaoAutomatica: [], startServer: 0, mount: 0, saved: 0 };
  let cfg = { ...initialConfig };
  const manager = new OptionsManager({
    dataDir: path.join(tmpdir(), 'tv-options-manager-test'),
    getConfig: () => cfg,
    saveConfig: (next) => { calls.saved += 1; cfg = next; },
    getServer: () => null,
    getMounter: () => ({}),
    getStatus: () => status,
    getVaultStatus: () => 'desbloqueado',
    getBotPoolStatus: () => botPoolStatus,
    hasApi: () => true,
    setMiniaturas: () => {},
    setReceberPreRelease: (enabled) => { calls.receberPreRelease.push(enabled); },
    setAtualizacaoAutomatica: (enabled) => { calls.atualizacaoAutomatica.push(enabled); },
    setTuning: () => {},
    mount: async () => { calls.mount += 1; },
    unmount: async () => {},
    startServer: async () => { calls.startServer += 1; },
    emit: () => {},
    log: () => {},
  });
  return { manager, calls, getConfig: () => cfg };
}

test('OptionsManager só reaplica toggles de canal quando o valor realmente muda', async () => {
  const { manager, calls } = createManager();

  await manager.apply({ receberPreRelease: true });
  await manager.apply({ receberPreRelease: true });
  await manager.apply({ receberPreRelease: false });
  assert.deepEqual(calls.receberPreRelease, [true, false], 'repetir o mesmo valor não pode redisparar a checagem');

  await manager.apply({ atualizacaoAutomatica: true });
  await manager.apply({ atualizacaoAutomatica: false });
  await manager.apply({ atualizacaoAutomatica: false });
  assert.deepEqual(calls.atualizacaoAutomatica, [false], 'repetir o mesmo valor não pode reaplicar o toggle');
});

test('OptionsManager monta ao ligar autoMount com vault desbloqueado e status conectado', async () => {
  const { manager, calls } = createManager('conectado');

  await manager.apply({ autoMount: true });
  assert.equal(calls.startServer, 1);
  assert.equal(calls.mount, 1);

  await manager.apply({ autoMount: true });
  assert.equal(calls.startServer, 1, 'autoMount já ligado não remonta a cada save');
  assert.equal(calls.mount, 1);
});

test('OptionsManager não monta ao ligar autoMount fora do estado conectado', async () => {
  const { manager, calls } = createManager('desconectado');

  await manager.apply({ autoMount: true });
  assert.equal(calls.startServer, 0);
  assert.equal(calls.mount, 0);
});


test('OptionsManager migra somente os defaults antigos de recuperação e preserva transferências escolhidas', () => {
  const { manager, calls, getConfig } = createManager('conectado', {
    autoMount: false, receberPreRelease: false, atualizacaoAutomatica: true,
    transfersSimultaneas: 20,
    tuning: { transfers: 20, uploadLanes: 2, decayFactor: 0.5, decayEvery: 10 },
  });
  const options = manager.read();
  assert.equal(options.tuning.decayFactor, 0.9);
  assert.equal(options.tuning.decayEvery, 24);
  assert.equal(options.transfersSimultaneas, 20);
  assert.equal(getConfig().uploadRecoveryPolicyVersion, 2);
  assert.equal(getConfig().tuning.adaptiveRecoveryVersion, undefined);
  assert.equal(calls.saved, 1);
  manager.read();
  assert.equal(calls.saved, 1, 'migração é idempotente');
});

test('OptionsManager preserva parâmetros de recuperação personalizados', () => {
  const { manager, calls, getConfig } = createManager('conectado', {
    autoMount: false, receberPreRelease: false, atualizacaoAutomatica: true,
    tuning: { decayFactor: 0.65, decayEvery: 18 },
  });
  const options = manager.read();
  assert.equal(options.tuning.decayFactor, 0.65);
  assert.equal(options.tuning.decayEvery, 18);
  assert.equal(getConfig().uploadRecoveryPolicyVersion, undefined);
  assert.equal(calls.saved, 0);
});

test('OptionsManager expõe saúde operacional do pool sem revelar tokens', () => {
  const { manager } = createManager('conectado', {
    autoMount: false,
    receberPreRelease: false,
    atualizacaoAutomatica: true,
    bots: [{ id: 'bot-a', name: 'Bot A', token: '123456:SECRET', enabled: true }],
  }, [{ id: 'bot-a', healthStatus: 'limited', rateLimitedUntil: Date.now() + 12_000, inFlight: 2, floods: 3 }]);

  const options = manager.read();
  assert.equal(options.bots[0].healthStatus, 'limited');
  assert.equal(options.bots[0].inFlight, 2);
  assert.equal(options.bots[0].floods, 3);
  assert.ok(options.bots[0].rateLimitedUntil > Date.now());
  assert.equal(Object.hasOwn(options.bots[0], 'token'), false);
  assert.notEqual(options.bots[0].tokenMasked, '123456:SECRET');
  assert.match(options.bots[0].tokenMasked, /\.\.\./);
});
