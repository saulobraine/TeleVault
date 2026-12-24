'use strict';
// Regressao N1 (Iris, auditoria sidebar Cofre/Opcoes): abrir Opcoes pelo
// popover do perfil mantinha Unidade destacada como item ativo da sidebar.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDomHarness, loadRuntime } = require('./support/renderer-harness.js');

function activeNavs(doc) {
  return doc.querySelectorAll('.nav').filter((btn) => btn.classList.contains('active'));
}

async function boot() {
  const harness = createDomHarness();
  loadRuntime(harness);
  await new Promise((resolve) => setImmediate(resolve));
  return {
    doc: harness.doc,
    trigger: harness.doc.querySelector('[data-profile-trigger]'),
    popover: harness.doc.querySelector('[data-profile-popover]'),
    optionsAction: harness.doc.querySelector('[data-profile-action="options"]'),
  };
}

test('abrir o popover do perfil limpa o ativo da sidebar e realca o gatilho', async () => {
  const { doc, trigger, popover } = await boot();
  assert.equal(activeNavs(doc).length, 1, 'a sidebar nasce com um item ativo');
  assert.equal(activeNavs(doc)[0].dataset.tela, 'unidade');

  trigger.click();

  assert.equal(popover.classList.contains('hidden'), false, 'popover aberto');
  assert.equal(activeNavs(doc).length, 0, 'nenhum item da sidebar ativo com o popover aberto');
  assert.equal(trigger.classList.contains('active'), true, 'gatilho do perfil recebe o realce');
});

test('fechar o popover do perfil sem escolher acao restaura o item ativo anterior', async () => {
  const { doc, trigger, popover } = await boot();
  trigger.click();
  assert.equal(activeNavs(doc).length, 0);

  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });

  assert.equal(popover.classList.contains('hidden'), true, 'popover fechado');
  assert.equal(trigger.classList.contains('active'), false, 'realce sai do gatilho');
  assert.equal(activeNavs(doc).length, 1, 'item ativo anterior restaurado');
  assert.equal(activeNavs(doc)[0].dataset.tela, 'unidade');
});

test('Opcoes pelo popover do perfil nao deixa item ativo na sidebar', async () => {
  const { doc, trigger, popover, optionsAction } = await boot();
  trigger.click();
  optionsAction.click();

  assert.equal(popover.classList.contains('hidden'), true, 'popover fechado ao escolher a acao');
  assert.equal(doc.getElementById('screenOptions').classList.contains('hidden'), false, 'tela de Opcoes visivel');
  assert.equal(activeNavs(doc).length, 0, 'sidebar sem item ativo enquanto Opcoes esta visivel');
  assert.equal(trigger.classList.contains('active'), false, 'realce nao fica preso apos escolher a acao');
  assert.equal(doc.querySelectorAll('.nav').length, 6, 'os 6 itens da sidebar continuam intactos');
});
