'use strict';
// Fase 3, H7: _partSendTimeoutMs era só um campo morto — declarado e lido,
// nunca setado em produção (45s fixo). tuning.ts não tinha campo algum
// para o timeout por parte. Correção: campo explícito partSendTimeoutMs no
// Tuning (default 45000 = PART_SEND_TIMEOUT_MS atual), resolvido com clamp
// no resolveTuning, e _sendPartWithRetry lê tuning.partSendTimeoutMs.
// Regressão: tuning customizado muda o timeout efetivo da parte.
const test = require('node:test');
const assert = require('node:assert/strict');

const { TelegramStorage } = require('../src/telegram');
const { DEFAULT_TUNING, resolveTuning } = require('../src/tuning');

test('H7: DEFAULT_TUNING expoe partSendTimeoutMs com o default atual de 45s', () => {
  assert.equal(DEFAULT_TUNING.partSendTimeoutMs, 45_000);
});

test('H7: resolveTuning honra valor explicito dentro da faixa e clampa fora', () => {
  assert.equal(resolveTuning({ partSendTimeoutMs: 90000 }).partSendTimeoutMs, 90000);
  assert.equal(resolveTuning({ partSendTimeoutMs: 100 }).partSendTimeoutMs, 5000);
  assert.equal(resolveTuning({ partSendTimeoutMs: 999999999 }).partSendTimeoutMs, 300000);
  assert.equal(resolveTuning({ partSendTimeoutMs: 'abc' }).partSendTimeoutMs, 45000);
  assert.equal(resolveTuning({}).partSendTimeoutMs, 45000);
});

test('H7: timeout efetivo da parte vem do tuning e retenta ate o teto de 8 timeouts', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  storage.tuning = { ...storage.tuning, partSendTimeoutMs: 40 };
  let attempts = 0;
  storage._botPool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({
      send: async () => {
        attempts++;
        return new Promise(() => {}); // trava -> timeout de 40ms do tuning
      },
    }),
    recoverAfterTimeout: async () => {},
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => {},
  };
  const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state),
    (error) => error.code === 'ETIMEDOUT' && error.isPartTimeout === true,
  );
  assert.equal(attempts, 8);
  assert.equal(state.retries, 7);
  assert.equal(state.error?.code, 'ETIMEDOUT');
});

test('H7: campo morto _partSendTimeoutMs removido da superficie do storage', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'upload.ts'), 'utf8');
  assert.doesNotMatch(src, /_partSendTimeoutMs/);
  assert.match(src, /tuning\.partSendTimeoutMs/);
});
