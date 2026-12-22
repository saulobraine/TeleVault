'use strict';
// Envelope IPC: thrown errors reach the renderer toast/inline error verbatim
// today (raw paths/messages). The envelope must sanitize the UI copy while
// the server log keeps the full message.
const test = require('node:test');
const assert = require('node:assert/strict');

const { registerEnveloped } = require('../src/main/ipc/ipc-handlers');
const { HeadlessSyncBlockedError } = require('../src/cfapi/sync-headless-runtime');
const { IndexCorruptedError } = require('../src/errors');
const { SyncJobBusyError } = require('../src/cfapi/sync-jobs');
const { SyncPlanInputError } = require('../src/cfapi/sync-planner');

function captureHandler(thrown) {
  const handlers = new Map();
  const logs = [];
  const ipc = { handle: (channel, fn) => handlers.set(channel, fn) };
  registerEnveloped(ipc, 'test:op', async () => { throw thrown; }, (line) => logs.push(line));
  return { invoke: () => handlers.get('test:op')({}, ), logs };
}

test('erro de disco sintetico: UI recebe a generica e o log recebe a mensagem completa', async () => {
  const raw = 'ENOSPC: no space left on device, write C:\\Users\\secret\\TeleVault\\index.json.tmp';
  const { invoke, logs } = captureHandler(Object.assign(new Error(raw), { code: 'ENOSPC' }));
  const res = await invoke();
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Erro na operação.');
  assert.ok(!String(res.error).includes('secret'), 'caminho absoluto nao pode vazar para a UI');
  assert.ok(logs.some((line) => line.includes(raw)), 'log do servidor mantem a mensagem completa');
});

test('codigos conhecidos mapeiam para mensagens fixas curtas em portugues', async () => {
  const cases = [
    [Object.assign(new Error('sync travado no caminho C:\\segredo'), { name: 'SyncPausedError' }), 'Sincronização pausada.'],
    [new HeadlessSyncBlockedError('headless-remote-index-locked', 'detalhe interno com caminho'), 'Operação bloqueada pela sincronização headless.'],
    [Object.assign(new Error('lock em C:\\segredo\\index.json'), { code: 'ELOCKED' }), 'Recurso ocupado por outra operação. Tente novamente.'],
    [Object.assign(new Error('argumento invalido /segredo'), { code: 'EINVAL' }), 'Dados inválidos para esta operação.'],
    [Object.assign(new Error('indice descomprimido excede o limite em C:\\segredo'), { code: 'ERR_INDEX_DECOMPRESS_TOO_LARGE' }), 'Índice excede o limite de processamento.'],
    [new IndexCorruptedError('indice corrompido em C:\\segredo\\index.json'), 'Índice corrompido. Restaure o backup para continuar.'],
  ];
  for (const [thrown, expected] of cases) {
    const { invoke, logs } = captureHandler(thrown);
    const res = await invoke();
    assert.equal(res.ok, false);
    assert.equal(res.error, expected);
    assert.ok(!String(res.error).includes('segredo'));
    assert.ok(logs.some((line) => line.includes(thrown.message)), 'log mantem o detalhe completo');
  }
});

test('throw nao-Error tambem vira a generica, sem vazar o valor', async () => {
  const { invoke } = captureHandler('falha crua com C:\\segredo');
  const res = await invoke();
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Erro na operação.');
});

test('handler que retorna { ok: false, error } de catalogo passa verbatim', async () => {
  const handlers = new Map();
  const ipc = { handle: (channel, fn) => handlers.set(channel, fn) };
  registerEnveloped(ipc, 'test:catalog', async () => ({ ok: false, error: 'Texto de catálogo fixo.' }), () => {});
  const res = await handlers.get('test:catalog')({});
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Texto de catálogo fixo.');
});

test('erros tipados de sync/indice tem copia propria em vez do generico', async () => {
  // IndexDecompressTooLargeError lives in the newer compressed-index on the
  // main tree; this worktree predates it, so the case uses the same shape
  // (Error com name/code) the envelope matches on.
  const tooLarge = Object.assign(new Error('indice descomprimido excede o limite em C:\\segredo'), {
    name: 'IndexDecompressTooLargeError',
    code: 'INDEX_DECOMPRESS_TOO_LARGE',
  });
  const cases = [
    [new SyncJobBusyError(), 'Sincronização ocupada no momento. Tente novamente.'],
    [tooLarge, 'Índice excede o limite de processamento.'],
    [new SyncPlanInputError('snapshot invalido em /segredo/caminho'), 'Dados inválidos para o plano de sincronização.'],
  ];
  for (const [thrown, expected] of cases) {
    const { invoke, logs } = captureHandler(thrown);
    const res = await invoke();
    assert.equal(res.ok, false);
    assert.equal(res.error, expected);
    assert.ok(logs.some((line) => line.includes(thrown.message)), 'log mantem o detalhe completo');
  }
});

test('getFileThumbnail passa pelo envelope: erro fora do try interno vira generica, nao rejeita cru', async () => {
  const { setupIpcHandlers } = require('../src/main/ipc/ipc-handlers');
  const handlers = new Map();
  const fakeIpc = {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeListener: () => {},
  };
  // O log especifico do thumbnail lanca (disco de log indisponivel naquele
  // instante); o envelope precisa capturar e responder generico.
  const log = (line) => {
    if (String(line).includes('[path redacted]')) throw new Error('log indisponivel em C:\\segredo\\app.log');
  };
  setupIpcHandlers(fakeIpc, {}, {}, {}, {}, log);
  const handler = handlers.get('getFileThumbnail');
  assert.equal(typeof handler, 'function');
  const res = await handler({}, '/photos/a.jpg', 'req-1');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Erro na operação.');
});

test('envelope preserva contagens e direcoes de acoes contextuais parciais sem expor campos arbitrarios', async () => {
  const handlers = new Map();
  const ipc = { handle: (channel, fn) => handlers.set(channel, fn) };
  registerEnveloped(ipc, 'fileContextAction', async () => ({
    ok: false,
    action: 'syncFolder',
    path: 'docs',
    skippedCount: 2,
    failedCount: 1,
    directions: [{ direction: 'local-to-cloud', state: 'partial', conflicts: 2, errors: 1 }],
    internalSecret: 'must-not-cross-ipc',
  }), () => {});
  const result = await handlers.get('fileContextAction')({});
  assert.equal(result.ok, false);
  assert.equal(result.data.action, 'syncFolder');
  assert.equal(result.data.skippedCount, 2);
  assert.equal(result.data.failedCount, 1);
  assert.equal(result.data.directions[0].state, 'partial');
  assert.equal('internalSecret' in result.data, false);
});
