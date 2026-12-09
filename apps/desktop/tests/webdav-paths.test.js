'use strict';
// Pure-logic tests for WebDAV path/token authorization helpers.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAuthorized, stripTokenPrefix } = require('../src/webdav/paths');

function requestWith(authorization) {
  return { headers: authorization === undefined ? {} : { authorization } };
}

const UNMATCHED = { matched: false, path: '/arquivo.txt' };

test('isAuthorized aceita o Bearer exato e rejeita valores diferentes', () => {
  assert.equal(isAuthorized('tok-secreto', requestWith('Bearer tok-secreto'), UNMATCHED), true);
  assert.equal(isAuthorized('tok-secreto', requestWith('Bearer tok-errado'), UNMATCHED), false);
  assert.equal(isAuthorized('tok-secreto', requestWith('Bearer tok-secreto-extra'), UNMATCHED), false);
  assert.equal(isAuthorized('tok-secreto', requestWith('tok-secreto'), UNMATCHED), false);
  assert.equal(isAuthorized('tok-secreto', requestWith(undefined), UNMATCHED), false);
});

test('isAuthorized sem token configurado libera e com prefixo casado libera', () => {
  assert.equal(isAuthorized(null, requestWith(undefined), UNMATCHED), true);
  assert.equal(isAuthorized('tok-secreto', requestWith(undefined), { matched: true, path: '/arquivo.txt' }), true);
});

test('stripTokenPrefix remove o prefixo do token e normaliza o restante', () => {
  assert.deepEqual(stripTokenPrefix('tok', '/tok/docs/a.txt'), { matched: true, path: '/docs/a.txt' });
  assert.deepEqual(stripTokenPrefix('tok', '/docs/a.txt'), { matched: false, path: '/docs/a.txt' });
  assert.deepEqual(stripTokenPrefix(null, '/docs/a.txt'), { matched: false, path: '/docs/a.txt' });
});
