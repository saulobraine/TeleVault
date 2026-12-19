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
