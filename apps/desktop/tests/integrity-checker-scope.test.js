'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { IntegrityChecker } = require('../src/engine/integrity-checker');

function file(path, msgId) {
  return {
    path,
    type: 'file',
    size: 1,
    parts: [{ msgId, chat: { id: 7 } }],
  };
}

test('integrity checker limits file and remote checks to the selected folder subtree', async () => {
  const nodes = [
    file('/docs/a.txt', 11),
    file('/docs/2026/b.txt', 12),
    file('/documents/outside.txt', 13),
  ];
  const remoteBatches = [];
  const result = await new IntegrityChecker().verify({
    index: { allNodes: () => nodes, get: (key) => nodes.find((node) => node.path === key) },
    masterKey: null,
    tg: {
      peer: {},
      async messagesExist(_chat, ids) {
        remoteBatches.push(ids);
        return ids.map(() => true);
      },
    },
    verificarRemoto: true,
    scopePath: '/docs',
    log() {},
    audit() {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.checkedFiles, 2);
  assert.equal(result.checkedParts, 2);
  assert.equal(result.remoteChecked, true);
  assert.equal(result.scopePath, '/docs');
  assert.deepEqual(remoteBatches, [[11, 12]]);
});

test('integrity checker scopes a file to that exact path only', async () => {
  const nodes = [
    file('/docs/a.txt', 21),
    file('/docs/a.txt/child.txt', 22),
    file('/docs/b.txt', 23),
  ];
  const result = await new IntegrityChecker().verify({
    index: { allNodes: () => nodes, get: (key) => nodes.find((node) => node.path === key) },
    masterKey: null,
    tg: null,
    verificarRemoto: false,
    scopePath: '/docs/a.txt',
    log() {},
    audit() {},
  });

  assert.equal(result.checkedFiles, 1);
  assert.equal(result.checkedParts, 1);
  assert.equal(result.scopePath, '/docs/a.txt');
});
