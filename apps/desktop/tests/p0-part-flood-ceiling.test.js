'use strict';
// Fase 2, H2 (Kestrel): flood em _sendPartWithRetry fazia continue infinito
// — sem contador de tentativas e sem sleep próprio (a pausa vinha só do
// gate do pool). FLOOD_WAIT persistente estacionava a parte para sempre,
// sem erro propagado. _sendMedia já tem teto (5 tentativas). Correção:
// teto de floods por parte coerente com o transiente (8) + sleepCancelável
// de 500ms entre floods, espelhando o ramo transiente logo abaixo.
// Prova do loop eterno: sender sempre FLOOD; antes do fix o teste estoura
// o timeout do runner (a promise nunca resolve); depois, lança no teto.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { TelegramStorage } = require('../src/telegram');

function makeStorage(sendImpl) {
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: () => {},
  });
  let released = 0;
  storage._botPool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({ send: sendImpl }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  return { storage, getReleased: () => released };
}

function floodError() {
  const err = new Error('FLOOD_WAIT_2');
  err.errorMessage = 'FLOOD_WAIT_2';
  err.seconds = 2;
  return err;
}

test('Fase2 H2: flood persistente lanca apos teto finito em vez de girar para sempre', async () => {
  let attempts = 0;
  const { storage, getReleased } = makeStorage(async () => {
    attempts++;
    throw floodError();
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state),
    /FLOOD/,
  );
  console.log(`H2 attempts=${attempts} floods=${state.floods} released=${getReleased()}`);
  assert.ok(attempts >= 3 && attempts <= 12, `tentativas fora do teto esperado: ${attempts}`);
  assert.equal(state.floods, attempts);
  assert.equal(getReleased(), attempts);
});

test('Fase2 H2: flood transiente (2x) seguido de sucesso conclui sem lancar', async () => {
  let attempts = 0;
  const { storage } = makeStorage(async () => {
    attempts++;
    if (attempts <= 2) throw floodError();
    return true;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state);
  assert.equal(attempts, 3);
  assert.equal(state.floods, 2);
});

test('Fase2 H2: flood via code 420 sem seconds tambem respeita o teto', async () => {
  let attempts = 0;
  const { storage } = makeStorage(async () => {
    attempts++;
    const err = new Error('420');
    err.code = '420';
    err.errorMessage = 'FLOOD_WAIT';
    throw err;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(
    storage._sendPartWithRetry({ filePart: 0, fileTotalParts: 2 }, state),
    /FLOOD|420/,
  );
  assert.ok(attempts >= 3 && attempts <= 12, `tentativas fora do teto esperado: ${attempts}`);
});

test('Fase2 H2: fonte do ramo flood tem teto e sleep cancelavel (contrato)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'upload.ts'), 'utf8');
  const sendPartRetryIdx = src.indexOf('TelegramStorage.prototype._sendPartWithRetry');
  const floodStart = src.indexOf('const floodWaitSeconds = getFloodWaitSeconds(err);', sendPartRetryIdx);
  assert.notEqual(floodStart, -1, 'o ramo deve usar o classificador comum de FLOOD_WAIT');
  const transientStart = src.indexOf('if (isTransientPartError(err))', floodStart);
  const floodBranch = src.slice(floodStart, transientStart === -1 ? undefined : transientStart);
  assert.match(floodBranch, /state\.floods\s*\+\+/);
  assert.match(floodBranch, /state\.floods\s*>=\s*8/);
  assert.match(floodBranch, /sleepCancelable\(waitMs,\s*isCancelled\)/);
});
