'use strict';
// Instrumentação completa de log do upload (Fase logs): cada retry/throw/
// flood/timeout/SESSION_REVOKED em _sendPartWithRetry e _sendMedia deixa
// linha correlacionável (arquivo? parte, tentativa n/max, latência, classe,
// errorMessage+message crus, decisão). Caminho feliz sem retry: ZERO linha
// nova por parte (volume). Log nunca pode quebrar o envio.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TelegramStorage } = require('../src/telegram');

function makeStorage(senderSend) {
  const logs = [];
  const storage = new TelegramStorage({
    apiId: '1',
    apiHash: 'hash',
    session: '',
    log: (...args) => logs.push(args.join(' ')),
  });
  let released = 0;
  storage._botPool = {
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({ send: senderSend }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => { released++; },
  };
  return { storage, logs, getReleased: () => released };
}

function partLines(logs) {
  return logs.filter((l) => /\[upload\]/.test(l));
}

test('log parte: sucesso na 1a tentativa nao loga por parte (sem spam)', async () => {
  const { storage, logs } = makeStorage(async () => true);
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 3, fileTotalParts: 10 }, state);
  assert.equal(partLines(logs).length, 0);
});

test('log parte: flood em outra parte nao faz parte limpa na 1a tentativa logar conclusao', async () => {
  const { storage, logs } = makeStorage(async () => true);
  const state = { floods: 3, floodMs: 9000, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 4, fileTotalParts: 10 }, state);
  assert.equal(partLines(logs).length, 0);
});

test('log parte: transiente em .message loga tentativa 1/8 classe transiente + conclusao', async () => {
  let attempts = 0;
  const { storage, logs } = makeStorage(async () => {
    attempts++;
    if (attempts === 1) throw new Error('socket hang up');
    return true;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 3, fileTotalParts: 10 }, state);
  const lines = partLines(logs);
  assert.ok(lines.some((l) => /parte=3\/10/.test(l) && /tentativa 1\/8/.test(l) && /classe=transiente/.test(l) && /socket hang up/.test(l)), JSON.stringify(lines));
  assert.ok(lines.some((l) => /concluida apos 2 tentativas/.test(l)), JSON.stringify(lines));
});

test('log parte: flood loga classe flood com retry_after e decisao de backoff', async () => {
  let attempts = 0;
  const { storage, logs } = makeStorage(async () => {
    attempts++;
    if (attempts === 1) {
      const err = new Error('FLOOD_WAIT_7');
      err.errorMessage = 'FLOOD_WAIT_7';
      err.seconds = 7;
      throw err;
    }
    return true;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await storage._sendPartWithRetry({ filePart: 5, fileTotalParts: 10 }, state);
  const lines = partLines(logs);
  assert.ok(lines.some((l) => /classe=flood/.test(l) && /retry_after=7s/.test(l) && /backoff 7000ms/.test(l)), JSON.stringify(lines));
});

test('log parte: teto de floods lanca com linha de throw final nomeada', async () => {
  const { storage, logs } = makeStorage(async () => {
    const err = new Error('FLOOD_WAIT_2');
    err.errorMessage = 'FLOOD_WAIT_2';
    err.seconds = 2;
    throw err;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(storage._sendPartWithRetry({ filePart: 1, fileTotalParts: 4 }, state), /FLOOD/);
  const lines = partLines(logs);
  assert.ok(lines.some((l) => /throw=teto-floods/.test(l)), JSON.stringify(lines));
  assert.ok(lines.some((l) => /resumo parte=1\/4/.test(l) && /floods=8/.test(l)), JSON.stringify(lines));
});

test('log parte: SESSION_REVOKED lanca na hora com classe nomeada', async () => {
  const { storage, logs } = makeStorage(async () => {
    const err = new Error('SESSION_REVOKED');
    err.errorMessage = 'AUTH_KEY_INVALID: SESSION_REVOKED';
    throw err;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(storage._sendPartWithRetry({ filePart: 2, fileTotalParts: 4 }, state), /SESSION_REVOKED/);
  const lines = partLines(logs);
  assert.ok(lines.some((l) => /classe=session-revoked/.test(l) && /throw=session-revoked/.test(l)), JSON.stringify(lines));
});

test('log parte: erro outro lanca com classe outro + crus errorMessage/message', async () => {
  const { storage, logs } = makeStorage(async () => {
    const err = new Error('weird failure');
    err.errorMessage = 'RPC_FAIL_X';
    throw err;
  });
  const state = { floods: 0, floodMs: 0, retries: 0 };
  await assert.rejects(storage._sendPartWithRetry({ filePart: 7, fileTotalParts: 9 }, state), /weird/);
  const lines = partLines(logs);
  assert.ok(lines.some((l) => /classe=outro/.test(l) && /errorMessage=RPC_FAIL_X/.test(l) && /message=weird failure/.test(l) && /throw=final/.test(l)), JSON.stringify(lines));
});

test('log media: resultado ambiguo em .message registra fail-sem-retry', async () => {
  const logs = [];
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: (...a) => logs.push(a.join(' ')) });
  let calls = 0;
  storage.client = {
    sendFile: async () => {
      calls++;
      throw new Error('socket hang up');
    },
  };
  storage._mediaPool = { run: async (t) => t(), notifySuccess: () => {}, notifyFlood: () => {} };
  await assert.rejects(() => storage._sendMedia('peer', 'handle', 'cap-log'), /socket hang up/);
  assert.equal(calls, 1);
  const lines = logs.filter((l) => /\[upload:media\]/.test(l));
  assert.ok(lines.some((l) => /tentativa 1\/6/.test(l) && /classe=resultado-ambiguo/.test(l) && /fail-sem-retry/.test(l)), JSON.stringify(lines));
});

test('log media: sucesso direto nao loga [upload:media]', async () => {
  const logs = [];
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: (...a) => logs.push(a.join(' ')) });
  storage.client = { sendFile: async () => ({ id: 56 }) };
  storage._mediaPool = { run: async (t) => t(), notifySuccess: () => {}, notifyFlood: () => {} };
  await storage._sendMedia('peer', 'handle', 'cap-ok');
  assert.equal(logs.filter((l) => /upload:media/.test(l)).length, 0);
});

test('log _sendMedia caminho feliz de parte grande via uploadFile nao quebra', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-log-ok-'));
  const file = path.join(dir, 'ok.bin');
  fs.writeFileSync(file, Buffer.alloc(2048, 3));
  const logs = [];
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: (...a) => logs.push(a.join(' ')) });
  storage.peer = { channelId: '555' };
  storage._botPool = {
    acquireEntry: async () => ({
      id: 'primary', name: 'Principal', token: null, isPrimary: true,
      pool: { laneCount: 2 },
      client: { sendFile: async () => ({ id: 61 }) },
    }),
    acquirePrimaryEntry: () => { throw new Error('nao deveria'); },
    releaseEntry: () => {},
    disableBot: () => {},
    acquire: async () => ({ bot: { id: 'primary', pool: { isConnected: () => true } }, lane: { index: 0 } }),
    senderFor: async () => ({ send: async () => true }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => {},
  };
  storage._tryParallelUpload = async () => 'handle-ok';
  storage._sendMedia = async () => ({ id: 61 });
  const res = await storage.uploadFile(file);
  assert.equal(res.msgId, 61);
});
