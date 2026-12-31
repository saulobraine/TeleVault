'use strict';
// Regressao Iris (test-infra): o fake de visual-capture.js deixava window.api
// como objeto plano (sem Proxy) e sem aoAbrirArquivoNoTeleVault, entao
// app.start() lancava e a captura saia toda "Desconectado".
const test = require('node:test');
const assert = require('node:assert/strict');

const { installFakeApi } = require('../scripts/visual-capture.js');

function freshApi() {
  const sandbox = {};
  global.window = sandbox;
  installFakeApi({ status: 'montado', activity: [], transferHistory: [] });
  return sandbox.api;
}

test('installFakeApi atribui o Proxy a window.api (metodo desconhecido nao lanca)', async () => {
  const api = freshApi();
  assert.equal(typeof api.metodoQueNaoExiste, 'function', 'Proxy cobre metodo ausente');
  const res = await api.metodoQueNaoExiste();
  assert.deepEqual(res, { ok: true, data: null });
});

test('installFakeApi expoe os handlers ao* como no-op sincrono', () => {
  const api = freshApi();
  for (const nome of ['aoMudarEstado', 'aoAvisoPerfilAntigo', 'aoAbrirArquivoNoTeleVault']) {
    assert.equal(typeof api[nome], 'function', `${nome} deve existir`);
    assert.equal(api[nome](() => {}), undefined, `${nome} e no-op sincrono (nao devolve Promise)`);
  }
});

test('installFakeApi mantem estado/opcoes/listarArquivos respondendo com envelope ok', async () => {
  const api = freshApi();
  const estado = await api.estado();
  assert.equal(estado.ok, true);
  assert.equal(estado.data.status, 'montado');
  const arquivos = await api.listarArquivos('/');
  assert.equal(arquivos.ok, true);
  assert.ok(Array.isArray(arquivos.data.entries));
});
