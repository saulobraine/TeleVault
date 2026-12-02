'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Api } = require('telegram');
const { CustomFile } = require('telegram/client/uploads');
const { TelegramStorage } = require('../src/telegram');

// Verifica a fila contínua do upload em pool: distribui as partes entre os
// senders, envia cada índice exatamente uma vez e reconstrói o arquivo.
test('_uploadParts distribui as partes entre os senders e reconstrói o arquivo', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const buf = randomBytes(9 * 512 * 1024 + 7); // 10 partes de 512 KiB (caminho SaveFilePart, < 10 MiB)
    const p = path.join(dir, 'x.bin');
    await writeFile(p, buf);

    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const recebidas = [];
    const usados = new Set();
    const sender = (id) => async () => ({
      isConnected: () => true,
      async send(req) { usados.add(id); recebidas.push(req); },
    });
    tg._uploadSenders = () => [sender(0), sender(1), sender(2)];

    let ultimaFrac = -1;
    const stats = {};
    const file = await tg._uploadParts(p, buf.length, 'x.bin', (f) => {
      assert.ok(f >= ultimaFrac && f <= 1);
      ultimaFrac = f;
    }, stats);

    const total = Math.ceil(buf.length / (512 * 1024));
    assert.equal(stats.partSize, 512 * 1024);
    assert.equal(stats.partCount, total);
    assert.ok(file instanceof Api.InputFile);
    assert.equal(file.parts, total);
    assert.equal(recebidas.length, total);
    assert.equal(usados.size, 3); // todas as conexões participaram (work-stealing)
    assert.deepEqual(recebidas.map((r) => r.filePart).sort((a, b) => a - b), [...Array(total).keys()]);
    const montado = Buffer.concat(recebidas.slice().sort((a, b) => a.filePart - b.filePart).map((r) => r.bytes));
    assert.deepEqual(montado, buf);
    assert.equal(ultimaFrac, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts falha em leitura curta em vez de enviar parte truncada', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'short.bin');
    await writeFile(p, randomBytes(100));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const enviados = [];
    tg._uploadSenders = () => [async () => ({
      isConnected: () => true,
      async send(req) { enviados.push(req); },
    })];
    await assert.rejects(() => tg._uploadParts(p, 100 + 5000, 'short.bin', null), /Leitura curta/);
    assert.equal(enviados.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('uploadFile cai no caminho padrão quando o upload paralelo falha', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'f.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    tg._uploadParts = async () => { throw new Error('pool falhou'); };
    let chamadas = 0;
    let ultimo = null;
    tg.client = { sendFile: async (_peer, opts) => { chamadas++; ultimo = opts; return { id: 42 }; } };
    const r = await tg.uploadFile(p, 'f.bin', 'cap', null);
    assert.equal(r.msgId, 42);
    assert.equal(chamadas, 1);
    assert.ok(ultimo.file instanceof CustomFile);
    assert.equal(ultimo.workers, 8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('_uploadParts usa InputFileBig e SaveBigFilePart acima de 10 MiB', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const size = 11 * 1024 * 1024; // > LARGE_FILE (10 MiB)
    const p = path.join(dir, 'big.bin');
    await writeFile(p, randomBytes(size));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    const recebidas = [];
    tg._uploadSenders = () => [async () => ({
      isConnected: () => true,
      async send(req) { recebidas.push(req); },
    })];
    const file = await tg._uploadParts(p, size, 'big.bin', null);
    const total = Math.ceil(size / (512 * 1024)); // <100 MiB, nossa parte fixa de 512 KiB
    assert.ok(file instanceof Api.InputFileBig);
    assert.equal(file.parts, total);
    assert.equal(recebidas.length, total);
    assert.ok(recebidas.every((r) => r instanceof Api.upload.SaveBigFilePart));
    assert.ok(recebidas.every((r) => r.fileTotalParts === total));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('uploadFile re-tenta a mídia com o MESMO handle e não re-sobe o arquivo', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-up-'));
  try {
    const p = path.join(dir, 'f.bin');
    await writeFile(p, randomBytes(64));
    const tg = new TelegramStorage({ apiId: 1, apiHash: 'x', log() {} });
    tg.peer = {};
    const handle = { fake: 'handle' };
    tg._uploadParts = async () => handle;
    const recebidos = [];
    tg.client = {
      sendFile: async (_peer, opts) => {
        recebidos.push(opts.file);
        if (recebidos.length === 1) throw Object.assign(new Error('flood'), { seconds: 1 });
        return { id: 7 };
      },
    };
    const r = await tg.uploadFile(p, 'f.bin', 'cap', null);
    assert.equal(r.msgId, 7);
    assert.equal(recebidos.length, 2);
    assert.equal(recebidos[0], handle);
    assert.equal(recebidos[1], handle); // mesmo handle: nunca re-sobe o arquivo
    assert.ok(!recebidos.some((f) => f instanceof CustomFile));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
