'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { Writable } = require('node:stream');

const { CfApiManager } = require('../src/cfapi');

function makeFakeSidecar() {
  const proc = new EventEmitter();
  const writes = [];
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = new Writable({
    write(chunk, _encoding, callback) {
      writes.push(chunk.toString());
      callback();
    },
  });
  proc.killed = false;
  proc.exitCode = null;
  return { proc, writes };
}

test('getDiskAllocationStats coalesces concurrent calls and backs off after failure', async () => {
  const { proc, writes } = makeFakeSidecar();
  const manager = new CfApiManager({
    syncRootPath: 'C:\\Users\\admin\\TeleVault',
    indexStore: { list: () => [] },
    driveServer: { port: 0, token: '' },
    log: () => {},
  });
  manager.attachSidecarListeners(proc);

  const p1 = manager.sendCommand({ action: 'getDiskAllocationStats', path: 'C:\\Users\\admin\\TeleVault' });
  const p2 = manager.sendCommand({ action: 'getDiskAllocationStats', path: 'c:/users/admin/televault' });
  assert.equal(writes.length, 1, 'concurrent calls must share a single IPC write');

  const req = JSON.parse(writes[0]);
  manager.handleSidecarMessage(Buffer.from(JSON.stringify({ id: req.id, ok: false, error: 'Sidecar command timeout' }) + '\n'));

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, 'rejected');
  assert.equal(r2.status, 'rejected');

  await assert.rejects(
    () => manager.sendCommand({ action: 'getDiskAllocationStats', path: 'C:\\Users\\admin\\TeleVault' }),
    /Sidecar command timeout/,
  );
  assert.equal(writes.length, 1, 'backoff must suppress follow-up RPCs right after timeout/error');
});

test('fetchPlaceholders backs off briefly after indexStore error without piling up list() calls', async () => {
  const { proc, writes } = makeFakeSidecar();
  let listCalls = 0;
  const manager = new CfApiManager({
    syncRootPath: 'C:\\Users\\admin\\TeleVault',
    indexStore: {
      list: () => {
        listCalls++;
        throw new Error('index busy');
      },
    },
    driveServer: { port: 0, token: '' },
    log: () => {},
  });
  manager.attachSidecarListeners(proc);

  manager.handleSidecarMessage(Buffer.from(JSON.stringify({ reqId: 101, rpc: 'fetchPlaceholders', dir: 'Docs', pattern: '*' }) + '\n'));
  await new Promise((resolve) => setTimeout(resolve, 25));
  manager.handleSidecarMessage(Buffer.from(JSON.stringify({ reqId: 102, rpc: 'fetchPlaceholders', dir: 'docs', pattern: '*' }) + '\n'));
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(listCalls, 1, 'second call during error backoff must not re-query indexStore');
  const replies = writes.map((line) => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].rpcReply, 101);
  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error, 'index busy');
  assert.equal(replies[1].rpcReply, 102);
  assert.equal(replies[1].ok, false);
  assert.equal(replies[1].error, 'index busy');
});
