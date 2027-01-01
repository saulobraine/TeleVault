'use strict';
// Regression (A3): messagesExist used to pair the requested ids with the
// response by ARRAY POSITION. When getMessages answers in a different order or
// with a shorter list, live files were reported as deleted; the next folder
// sweep then removed the real Telegram messages. Matching must be by msgId.

const test = require('node:test');
const assert = require('node:assert/strict');
const { TelegramStorage } = require('../src/telegram');

function message(msgId, { hasMedia = true } = {}) {
  return hasMedia ? { id: msgId, media: { kind: 'document' } } : { id: msgId };
}

function storageReturning(messages) {
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
  tg.peer = null;
  tg.client = { getMessages: async () => messages };
  return tg;
}

test('messagesExist casa por msgId quando o Telegram devolve a lista reordenada', async () => {
  const tg = storageReturning([message(11, { hasMedia: false }), message(10)]);
  const exists = await tg.messagesExist(null, [10, 11]);
  assert.deepEqual(exists, [true, false],
    'a mensagem 10 vive e a 11 sumiu; o casamento posicional invertia os dois');
});

test('messagesExist casa por msgId tambem com id grande (2147483647)', async () => {
  const bigId = 2147483647;
  const tg = storageReturning([message(bigId, { hasMedia: false }), message(bigId - 1)]);
  const exists = await tg.messagesExist(null, [bigId - 1, bigId]);
  assert.deepEqual(exists, [true, false], 'ids grandes seguem casando por id, nao por posicao');
});

test('messagesExist nao marca como apagado um id fora de uma resposta truncada', async () => {
  const tg = storageReturning([message(12), message(10)]);
  const exists = await tg.messagesExist(null, [10, 11, 12]);
  assert.deepEqual(exists, [true, true, true],
    'id ausente numa resposta curta nao e prova de exclusao: nao pode apagar arquivo vivo');
});
