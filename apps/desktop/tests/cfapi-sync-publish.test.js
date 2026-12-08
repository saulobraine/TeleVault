'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planPublication } = require('../src/cfapi/sync-publish');
const { indexNodeVersionToken } = require('../src/index-store/version');

function node(p, overrides = {}) {
  return { path: p, type: 'file', size: 10, mtime: 100, fileId: `fid-${p}`, parts: [], ...overrides };
}

test('merge keeps unrelated remote nodes untouched and only replaces touched paths', () => {
  const keep = node('/keep.txt', { size: 5, mtime: 50 });
  const old = node('/docs/a.txt', { size: 10, mtime: 100 });
  const uploaded = node('/docs/a.txt', { size: 12, mtime: 200, fileId: 'fid-new', parts: [{ msgId: 9, size: 12, chat: { type: 'channel', id: 1 } }] });
  const remote = { app: 'televault', version: 1, rev: 7, nodes: [keep, old], meta: { pastas: { '/keep.txt': { path: '/keep.txt' } } } };
  const plan = planPublication(remote, [{ path: '/docs/a.txt', expectedVersion: indexNodeVersionToken(old), uploadedNode: uploaded }]);
  assert.equal(plan.status, 'ready');
  assert.equal(plan.json.rev, 8);
  const byPath = new Map(plan.json.nodes.map((n) => [n.path, n]));
  assert.deepEqual(byPath.get('/keep.txt'), keep, 'unrelated node preserved verbatim');
  assert.equal(byPath.get('/docs/a.txt').fileId, 'fid-new');
  assert.deepEqual(plan.json.meta, remote.meta, 'meta is carried over');
  assert.deepEqual(plan.touchedPaths, ['/docs/a.txt']);
});

test('merge refuses to overwrite a touched path whose remote version moved', () => {
  const remoteNew = node('/docs/a.txt', { size: 44, mtime: 444, fileId: 'someone-else' });
  const uploaded = node('/docs/a.txt', { size: 12, mtime: 200, fileId: 'fid-new' });
  const remote = { rev: 2, nodes: [remoteNew], meta: {} };
  const staleExpected = indexNodeVersionToken(node('/docs/a.txt', { size: 10, mtime: 100 }));
  const plan = planPublication(remote, [{ path: '/docs/a.txt', expectedVersion: staleExpected, uploadedNode: uploaded }]);
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.path, '/docs/a.txt');
  assert.equal(plan.reason, 'remote-changed-elsewhere');
});

test('merge treats create where the path should be absent but now exists as a conflict', () => {
  const remoteNew = node('/docs/a.txt', { size: 1, mtime: 1 });
  const uploaded = node('/docs/a.txt', { size: 12, mtime: 200, fileId: 'fid-new' });
  const plan = planPublication({ rev: 2, nodes: [remoteNew], meta: {} }, [
    { path: '/docs/a.txt', expectedVersion: null, uploadedNode: uploaded },
  ]);
  assert.equal(plan.status, 'conflict');
  assert.equal(plan.reason, 'remote-entry-created-elsewhere');
});

test('merge of multiple touched paths succeeds when none diverged', () => {
  const a = node('/a.txt', { size: 1, mtime: 1 });
  const b = node('/b.txt', { size: 2, mtime: 2 });
  const uploads = [
    { path: '/a.txt', expectedVersion: indexNodeVersionToken(a), uploadedNode: node('/a.txt', { size: 11, mtime: 11 }) },
    { path: '/b.txt', expectedVersion: null, uploadedNode: node('/b.txt', { size: 22, mtime: 22 }) },
  ];
  const plan = planPublication({ rev: 1, nodes: [a], meta: {} }, uploads);
  assert.equal(plan.status, 'ready');
  const byPath = new Map(plan.json.nodes.map((n) => [n.path, n]));
  assert.equal(byPath.get('/a.txt').size, 11);
  assert.equal(byPath.get('/b.txt').size, 22);
  assert.equal(plan.json.rev, 2);
});
