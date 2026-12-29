'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShellCommandHandler } = require('../src/cfapi/shell-command-handler');

test('pin e unpin usam o fluxo canônico de ações do runtime', async () => {
  const calls = [];
  const handler = createShellCommandHandler({
    performFileAction: async (action, relPath) => { calls.push(['file', action, relPath]); },
    forwardLifecycleEvent: async (event) => { calls.push(['lifecycle', event]); },
    openInApp: async (relPath) => { calls.push(['open', relPath]); },
  });

  await handler('pin', 'docs/a.txt');
  await handler('unpin', 'docs/a.txt');

  assert.deepEqual(calls, [
    ['file', 'pin', 'docs/a.txt'],
    ['file', 'dehydrate', 'docs/a.txt'],
  ]);
});

test('sync aguarda o processamento do evento de lifecycle', async () => {
  const calls = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const handler = createShellCommandHandler({
    performFileAction: async () => {},
    forwardLifecycleEvent: async (event) => { calls.push(event); await pending; },
    openInApp: async () => {},
  });

  let settled = false;
  const action = handler('sync', 'docs/a.txt').then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.deepEqual(calls, [{ event: 'fileClosed', path: 'docs/a.txt' }]);
  release();
  await action;
  assert.equal(settled, true);
});

test('open encaminha o caminho selecionado para a ação de abrir no TeleVault', async () => {
  const opened = [];
  const handler = createShellCommandHandler({
    performFileAction: async () => {},
    forwardLifecycleEvent: async () => {},
    openInApp: async (relPath) => { opened.push(relPath); },
  });

  await handler('open', 'docs/a.txt');
  assert.deepEqual(opened, ['docs/a.txt']);
});

test('sync nativo usa sync por escopo para pastas e lifecycle para arquivos', async () => {
  const calls = [];
  const handler = createShellCommandHandler({
    performFileAction: async () => {},
    forwardLifecycleEvent: async (event) => { calls.push(['file', event]); },
    classifyItem: (relPath) => relPath === 'docs' ? 'dir' : 'file',
    syncFolder: async (relPath) => { calls.push(['folder', relPath]); },
    openInApp: async () => {},
  });

  await handler('sync', 'docs');
  await handler('sync', 'docs/a.txt');
  assert.deepEqual(calls, [
    ['folder', 'docs'],
    ['file', { event: 'fileClosed', path: 'docs/a.txt' }],
  ]);
});

test('sync nativo falha fechado se pasta nao tiver servico por escopo', async () => {
  const handler = createShellCommandHandler({
    performFileAction: async () => {},
    forwardLifecycleEvent: async () => { assert.fail('diretorio nao deve emitir fileClosed'); },
    classifyItem: () => 'dir',
    openInApp: async () => {},
  });
  await assert.rejects(() => handler('sync', 'docs'), /Sincronizacao por pasta indisponivel/);
});

test('ShellCommandHandler deduplica comando repetido para o mesmo caminho enquanto esta em andamento', async () => {
  const calls = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const handler = createShellCommandHandler({
    performFileAction: async (action, relPath) => { calls.push([action, relPath]); await hold; },
    forwardLifecycleEvent: async () => {},
    openInApp: async () => {},
  });

  const first = handler('pin', 'Docs\\\\A.txt');
  await new Promise((resolve) => setImmediate(resolve));
  const duplicate = handler('pin', 'docs/a.TXT');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['pin', 'Docs\\\\A.txt']]);
  release();
  await Promise.all([first, duplicate]);
  await handler('pin', 'docs/a.TXT');
  assert.equal(calls.length, 2, 'novo comando pode executar depois que o anterior termina');
});
