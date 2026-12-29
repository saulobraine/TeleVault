'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  registerChildProcess,
  unregisterChildProcess,
  killAllRegisteredChildrenSync,
  killChildProcessSync,
  getRegisteredChildCount,
} = require('../src/main/child-process-registry');

function makeFakeChild(pid = 4242, exitCode = null) {
  const emitter = new EventEmitter();
  const calls = [];
  emitter.pid = pid;
  emitter.exitCode = exitCode;
  emitter.kill = (signal) => {
    calls.push({ method: 'kill', signal });
    return true;
  };
  emitter.calls = calls;
  return emitter;
}

test('registerChildProcess and unregisterChildProcess track active children, remove exit listener, and auto-clean on exit', () => {
  killAllRegisteredChildrenSync({ platform: 'linux' });
  const child = makeFakeChild(1001);
  registerChildProcess(child);
  assert.equal(getRegisteredChildCount(), 1);
  assert.equal(child.listenerCount('exit'), 1);

  child.emit('exit', 0);
  assert.equal(getRegisteredChildCount(), 0);
  assert.equal(child.listenerCount('exit'), 0);

  registerChildProcess(child);
  assert.equal(getRegisteredChildCount(), 1);
  assert.equal(child.listenerCount('exit'), 1);
  unregisterChildProcess(child);
  assert.equal(getRegisteredChildCount(), 0);
  assert.equal(child.listenerCount('exit'), 0);
});

test('killChildProcessSync skips invalid, non-integer, zero, negative, and Infinity PIDs', () => {
  for (const badPid of [undefined, null, 0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const child = makeFakeChild(0);
    child.pid = badPid;
    const spawnCalls = [];
    killChildProcessSync(child, {
      platform: 'win32',
      spawnSyncImpl: (...args) => {
        spawnCalls.push(args);
        return { status: 0 };
      },
    });
    assert.deepEqual(child.calls, []);
    assert.deepEqual(spawnCalls, []);
  }
});

test('killChildProcessSync calls kill() then taskkill /PID /T /F on Windows', () => {
  const child = makeFakeChild(9876);
  const spawnCalls = [];
  killChildProcessSync(child, {
    platform: 'win32',
    spawnSyncImpl: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return { status: 0 };
    },
  });

  assert.deepEqual(child.calls, [{ method: 'kill', signal: undefined }]);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, 'taskkill');
  assert.deepEqual(spawnCalls[0].args, ['/PID', '9876', '/T', '/F']);
  assert.equal(spawnCalls[0].opts.windowsHide, true);
  assert.equal(spawnCalls[0].opts.stdio, 'ignore');
  assert.equal(spawnCalls[0].opts.timeout, 3000);
});

test('killAllRegisteredChildrenSync uses SIGKILL on non-Windows and skips already-exited processes', () => {
  killAllRegisteredChildrenSync({ platform: 'linux' });
  const alive = makeFakeChild(2001, null);
  const exited = makeFakeChild(2002, 0);
  registerChildProcess(alive);
  registerChildProcess(exited);

  killAllRegisteredChildrenSync({ platform: 'linux' });
  assert.equal(getRegisteredChildCount(), 0);
  assert.deepEqual(alive.calls, [{ method: 'kill', signal: 'SIGKILL' }]);
  assert.deepEqual(exited.calls, []);
});
