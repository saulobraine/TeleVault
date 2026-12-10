'use strict';

// Rajada pos-mount (final5): N callbacks fetchPlaceholders identicos do
// Explorer coalescem em 1 listagem no host — os demais reusam a promise
// inflight. Sem o debounce, cada callback re-listava sob contenção do
// createPlaceholdersFromIndex (14k placeholders) ate estourar o watchdog de
// 2s do sidecar (46 timeouts, log vivo, dreno E1 adiado).

const test = require('node:test');
const assert = require('node:assert/strict');
const { CfApiManager } = require('../src/cfapi');

function makeManager(listImpl) {
  const manager = Object.create(CfApiManager.prototype);
  manager.config = {
    syncRootPath: 'C:\\SyncRoot',
    log: () => {},
    indexStore: { list: listImpl },
    driveServer: { port: 0, token: '' },
  };
  manager.pendingRequests = new Map();
  manager.requestId = 0;
  manager.isReady = false;
  manager.sidecar = null;
  manager.stdoutBuffer = '';
  const replies = [];
  manager._fetchPlaceholdersInflight = new Map();
  manager._fetchPlaceholdersCache = new Map();
  manager.writeSidecarMessage = (payload) => replies.push(payload);
  return { manager, replies };
}

function rpcMsg(reqId, dir = '', pattern = '') {
  return { rpc: 'fetchPlaceholders', reqId, dir, pattern };
}

async function flush(ms = 30) {
  await new Promise((r) => setTimeout(r, ms));
}

test('rajada identica coalesce: 46 callbacks mesmo dir -> 1 listagem', async () => {
  let listCalls = 0;
  const { manager, replies } = makeManager(() => {
    listCalls++;
    return [{ path: '/a.txt', type: 'file', size: 10 }];
  });
  for (let i = 1; i <= 46; i++) manager.handleFetchPlaceholdersRpc(rpcMsg(i));
  await flush(60);

  assert.equal(listCalls, 1, `list() chamado ${listCalls}x (esperado 1)`);
  assert.equal(replies.length, 46);
  assert.ok(replies.every((r) => r.ok === true));
  assert.deepEqual(replies.map((r) => r.rpcReply), Array.from({ length: 46 }, (_, i) => i + 1));
});

test('dirs diferentes nao coalescem entre si', async () => {
  let listCalls = 0;
  const { manager, replies } = makeManager(() => { listCalls++; return []; });
  manager.handleFetchPlaceholdersRpc(rpcMsg(1, '', ''));
  manager.handleFetchPlaceholdersRpc(rpcMsg(2, 'PastaA', ''));
  manager.handleFetchPlaceholdersRpc(rpcMsg(3, '', ''));
  await flush(60);

  assert.equal(listCalls, 2);
  assert.equal(replies.length, 3);
});

test('apos resolver, proximo callback re-lista (inflight limpo)', async () => {
  let listCalls = 0;
  const { manager } = makeManager(() => { listCalls++; return []; });
  manager.handleFetchPlaceholdersRpc(rpcMsg(1));
  await flush(40);
  // Cache TTL (2s): dentro da janela o 2o callback reutiliza a listagem;
  // apos expirar, re-lista. Limpa o cache p/ provar o caminho do inflight.
  manager._fetchPlaceholdersCache.clear();
  manager.handleFetchPlaceholdersRpc(rpcMsg(2));
  await flush(40);
  assert.equal(listCalls, 2);
});

test('erro de listagem vira reply ok:false nomeado p/ todos da rajada', async () => {
  const { manager, replies } = makeManager(() => { throw new Error('indice explodiu'); });
  manager.handleFetchPlaceholdersRpc(rpcMsg(1));
  manager.handleFetchPlaceholdersRpc(rpcMsg(2));
  await flush(60);

  assert.equal(replies.length, 2);
  assert.ok(replies.every((r) => r.ok === false && /indice explodiu/.test(r.error)));
});
