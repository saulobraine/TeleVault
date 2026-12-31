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
  const logs = [];
  manager.config = {
    syncRootPath: 'C:\\SyncRoot',
    log: (...args) => logs.push(args.join(' ')),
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
  return { manager, replies, logs };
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


test('fetchPlaceholders registra latência lenta sem expor caminhos locais', async () => {
  const { manager, logs } = makeManager(() => {
    const until = Date.now() + 275;
    while (Date.now() < until) { /* simula contenção síncrona do índice */ }
    return [];
  });
  manager.handleFetchPlaceholdersRpc(rpcMsg(99, 'PastaPrivada', '*'));
  await flush(20);
  assert.ok(logs.some((line) => /fetchPlaceholders lento elapsedMs=\d+ source=index entries=0/.test(line)), logs.join('\\n'));
  assert.ok(logs.every((line) => !line.includes('PastaPrivada') && !line.includes('SyncRoot')));
});


test('variantes de caixa e separadores Windows compartilham o mesmo fetchPlaceholders', async () => {
  let listCalls = 0;
  const nodes = Array.from({ length: 2001 }, (_, i) => ({ path: '/Pasta/Sub/arquivo-' + i + '.txt', type: 'file', size: 1 }));
  const { manager, replies } = makeManager(() => { listCalls += 1; return nodes; });
  manager.handleFetchPlaceholdersRpc(rpcMsg(101, 'Pasta' + String.fromCharCode(92) + 'Sub', '*.TXT'));
  manager.handleFetchPlaceholdersRpc(rpcMsg(102, '/pasta/sub/', '*.txt'));
  await flush(80);
  assert.equal(listCalls, 1, 'variações equivalentes não devem provocar listagens duplicadas');
  assert.equal(replies.length, 2);
  assert.ok(replies.every((reply) => reply.ok === true));
});

test('single-flight coalescing funciona em instancia Object.create sem Maps nem _now inicializados', async () => {
  let listCalls = 0;
  const manager = Object.create(CfApiManager.prototype);
  const replies = [];
  manager.config = {
    syncRootPath: 'C:\\SyncRoot',
    log: () => {},
    indexStore: {
      list: () => {
        listCalls += 1;
        return Array.from({ length: 2050 }, (_, i) => ({ path: `/Docs/file-${i}.bin`, type: 'file', size: i }));
      },
    },
    driveServer: { port: 0, token: '' },
  };
  manager.writeSidecarMessage = (payload) => replies.push(payload);

  manager.handleFetchPlaceholdersRpc(rpcMsg(1, 'Docs', '*'));
  manager.handleFetchPlaceholdersRpc(rpcMsg(2, 'Docs', '*'));
  await flush(80);

  assert.equal(listCalls, 1, `list() chamado ${listCalls}x (esperado 1)`);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies.map((r) => r.rpcReply), [1, 2]);
  assert.ok(replies.every((r) => r.ok === true && r.entries.length === 2050));
});
