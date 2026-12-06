'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { instrumentRpc } = require('../src/telegram/storage');

function req(name, extra) {
  return Object.assign({ className: name }, extra);
}

test('instrumentRpc registra método, duração e retorno resumido', async () => {
  const lines = [];
  let clock = 0;
  const client = { async invoke() { clock += 7; return { id: 42, messages: [1, 2, 3] }; } };
  instrumentRpc(client, (line) => lines.push(line), () => clock);

  await client.invoke(req('messages.SendMedia'));

  assert.equal(lines.length, 1);
  assert.match(lines[0], /^RPC messages\.SendMedia 7ms ok \[id=42 msgs=3\]$/);
});

test('instrumentRpc detalha a requisição e o erro com retry_after', async () => {
  const lines = [];
  const client = {
    async invoke() {
      const err = new Error('FLOOD_WAIT');
      err.code = 420;
      err.errorMessage = 'FLOOD_WAIT_14';
      err.seconds = 14;
      throw err;
    },
  };
  instrumentRpc(client, (line) => lines.push(line));

  await assert.rejects(() =>
    client.invoke(req('upload.SaveBigFilePart', { filePart: 3, fileTotalParts: 400, bytes: Buffer.alloc(512) }))
  );

  assert.match(lines[0], /^RPC upload\.SaveBigFilePart \[parte=3\/400 512B\] \d+ms ERR 420 FLOOD_WAIT_14 retry_after=14s$/);
});

test('instrumentRpc pula RPCs de keepalive e não perde o resultado', async () => {
  const lines = [];
  const client = { async invoke() { return true; } };
  instrumentRpc(client, (line) => lines.push(line));

  assert.equal(await client.invoke(req('Ping')), true);
  await client.invoke(req('updates.GetState'));
  await client.invoke(req('help.GetSomething'));

  assert.equal(lines.length, 1);
  assert.match(lines[0], /^RPC help\.GetSomething \d+ms ok =true$/);
});
