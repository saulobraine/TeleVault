'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');

test('DriveServer.cancelTransfer is idempotent while and after cancellation settles', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cancel-idempotent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = new DriveServer({ index: new IndexStore(path.join(dir, 'index.json')), tmpDir: path.join(dir, 'tmp') });
  let cancelCalls = 0;
  server.registerTransferControl('transfer-1', { cancel: () => { cancelCalls += 1; } });

  assert.equal(server.cancelTransfer('transfer-1'), true);
  assert.equal(server.cancelTransfer('transfer-1'), true, 'duplicate request is acknowledged');
  assert.equal(cancelCalls, 1, 'underlying cancellation runs only once');

  server._untrack({ id: 'transfer-1', type: 'baixando', name: 'video.mp4', path: '/video.mp4', done: 0, total: 1, started: Date.now() });
  assert.equal(server.cancelTransfer('transfer-1'), true, 'late duplicate remains idempotent');
  assert.equal(cancelCalls, 1);

  let restartedCalls = 0;
  server.registerTransferControl('transfer-1', { cancel: () => { restartedCalls += 1; } });
  assert.equal(server.cancelTransfer('transfer-1'), true, 'new registration clears prior cancellation marker');
  assert.equal(restartedCalls, 1);
  assert.equal(server.cancelTransfer('unknown'), false, 'unknown transfer is not reported as cancelled');
});

test('historical transfer rows hide pause, cancel and part retry controls', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-renderers.js'), 'utf8');
  const view = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-view.js'), 'utf8');
  assert.match(renderer, /part\.status === 'error' && \(!cb\.canControl \|\| cb\.canControl\(item\)\)/);
  assert.match(renderer, /if \(!cb\.canControl \|\| cb\.canControl\(item\)\)\s*act\.append\(/);
  assert.match(view, /canControl: \(item\) => item\.id != null && activeIds\.has\(String\(item\.id\)\)/);
  assert.match(view, /if\s*\(this\._cancellingIds\.has\(id\)\)\s*return;/);
});
