'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getFloodWaitSeconds, isPermanentBotAuthError } = require('../src/telegram/bot-errors');
const { BotPool } = require('../src/telegram/bot-pool');

const primaryPool = { laneCount: 1, notifyFlood() {}, notifySuccess() {} };

function makeSessionManager(error) {
  const disabled = new Map();
  return {
    disabled,
    isBotDisabled: (id) => disabled.has(id),
    disableBot: (id, _name, reason) => disabled.set(id, reason),
    getOrCreateSession: async () => { throw error; },
  };
}

test('classificador desativa somente erros permanentes de autenticação do bot', () => {
  for (const error of [
    Object.assign(new Error('BOT_TOKEN_INVALID'), { errorMessage: 'BOT_TOKEN_INVALID' }),
    Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' }),
    Object.assign(new Error('SESSION_REVOKED'), { errorMessage: 'SESSION_REVOKED' }),
    Object.assign(new Error('USER_DEACTIVATED_BAN'), { errorMessage: 'USER_DEACTIVATED_BAN' }),
  ]) assert.equal(isPermanentBotAuthError(error), true);
});

test('FLOOD_WAIT extrai o período integral de mensagens sem propriedade seconds', () => {
  assert.equal(getFloodWaitSeconds(Object.assign(new Error('FLOOD_WAIT_920'), { code: '420' })), 920);
  assert.equal(getFloodWaitSeconds({ errorMessage: 'FLOOD_WAIT_30' }), 30);
  assert.equal(getFloodWaitSeconds({ code: '420' }), 1);
  assert.equal(getFloodWaitSeconds(Object.assign(new Error('420'), { code: '420', errorMessage: 'FLOOD_WAIT' })), 1);
});

test('classificador preserva contas em FLOOD_WAIT, HTTP transitório, timeout e erro de rede', () => {
  for (const error of [
    Object.assign(new Error('FLOOD_WAIT_920'), { code: '420', seconds: 920 }),
    Object.assign(new Error('Internal Server Error'), { status: 500 }),
    Object.assign(new Error('Bad Gateway'), { status: 502 }),
    Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
    Object.assign(new Error('temporary import auth failure'), { code: 'ESESSIONIMPORT' }),
    Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }),
  ]) assert.equal(isPermanentBotAuthError(error), false);
});

test('BotSessionManager não desativa conta quando criação de sessão falha temporariamente', async () => {
  const { BotSessionManager } = require('../src/telegram/bot-sessions');
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => ({}),
    createSession: async () => { throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }); },
  });
  await assert.rejects(manager.getOrCreateSession({ id: 'bot-a', name: 'Bot A', token: '111:AAA' }), /socket reset/);
  assert.equal(manager.isBotDisabled('bot-a'), false);
});

test('BotSessionManager persiste callback de desativação automática para credencial inválida', async () => {
  const { BotSessionManager } = require('../src/telegram/bot-sessions');
  const disabled = [];
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => ({}),
    createSession: async () => { throw Object.assign(new Error('BOT_TOKEN_INVALID'), { errorMessage: 'BOT_TOKEN_INVALID' }); },
    onBotDisabled: (id, reason) => disabled.push({ id, reason }),
  });
  await assert.rejects(manager.getOrCreateSession({ id: 'bot-invalid', name: 'Inválido', token: '111:AAA' }));
  assert.equal(manager.isBotDisabled('bot-invalid'), true);
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].id, 'bot-invalid');
});

test('falta permanente de acesso ao canal desativa automaticamente a conta e persiste o motivo', async () => {
  const { BotSessionManager } = require('../src/telegram/bot-sessions');
  const disabled = [];
  const manager = new BotSessionManager({
    apiId: 1,
    apiHash: 'hash',
    getTuning: () => ({}),
    createSession: async () => { throw Object.assign(new Error('CHAT_ADMIN_REQUIRED'), { errorMessage: 'CHAT_ADMIN_REQUIRED' }); },
    onBotDisabled: (id, reason) => disabled.push({ id, reason }),
  });
  await assert.rejects(manager.getOrCreateSession({ id: 'bot-channel', name: 'Canal', token: '111:AAA' }));
  assert.equal(manager.isBotDisabled('bot-channel'), true);
  assert.equal(disabled[0].reason, 'CHAT_ADMIN_REQUIRED');
});

test('BotPool não desativa bot quando a criação da sessão falha com erro transitório', async () => {
  const manager = makeSessionManager(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
  const pool = new BotPool({ primaryPool, bots: [{ id: 'bot-a', name: 'Bot A', token: '111:AAA' }], sessionManager: manager });
  const selected = await pool.acquireEntry();
  assert.equal(selected.id, 'primary');
  assert.equal(manager.disabled.has('bot-a'), false);
});

test('FLOOD_WAIT ao importar autorização limita apenas a conta afetada e usa a principal', async () => {
  const { BotPool } = require('../src/telegram/bot-pool');
  const manager = makeSessionManager(Object.assign(new Error('FLOOD_WAIT_920'), { code: '420', seconds: 920 }));
  const pool = new BotPool({ primaryPool, bots: [{ id: 'bot-a', name: 'Bot A', token: '111:AAA' }], sessionManager: manager });
  const selected = await pool.acquireEntry();
  assert.equal(selected.id, 'primary');
  assert.equal(manager.disabled.has('bot-a'), false);
  assert.ok(pool.entries().find((entry) => entry.id === 'bot-a').rateLimitedUntil > Date.now() + 919_000);
});

test('BotPool desativa bot somente quando a autenticação é comprovadamente inválida', async () => {
  const manager = makeSessionManager(Object.assign(new Error('BOT_TOKEN_INVALID'), { errorMessage: 'BOT_TOKEN_INVALID' }));
  const pool = new BotPool({ primaryPool, bots: [{ id: 'bot-a', name: 'Bot A', token: '111:AAA' }], sessionManager: manager });
  const selected = await pool.acquireEntry();
  assert.equal(selected.id, 'primary');
  assert.equal(manager.disabled.has('bot-a'), true);
});
