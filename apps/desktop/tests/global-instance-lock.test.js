'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  acquireGlobalInstanceLock,
  resolveGlobalInstanceLockPath,
} = require('../src/main/global-instance-lock');

test('resolveGlobalInstanceLockPath places lock outside userData on Windows and other OS', () => {
  assert.equal(
    resolveGlobalInstanceLockPath('win32', 'C:\\Users\\Alice\\AppData\\Local', 'C:\\Temp'),
    path.join('C:\\Users\\Alice\\AppData\\Local', 'TeleVault', 'instance.lock'),
  );
  assert.equal(
    resolveGlobalInstanceLockPath('linux', undefined, '/tmp'),
    path.join('/tmp', 'televault-instance.lock'),
  );
});

test('acquireGlobalInstanceLock acquires atomically and blocks a live holder', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-global-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'instance.lock');

  const first = acquireGlobalInstanceLock({
    lockPath,
    pid: 1111,
    isPidAlive: () => 'alive',
    registerExitHook: false,
  });
  assert.equal(first.acquired, true);
  const payload = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(payload.pid, 1111);
  assert.equal(typeof payload.startedAt, 'string');

  const second = acquireGlobalInstanceLock({
    lockPath,
    pid: 2222,
    isPidAlive: () => 'alive',
    registerExitHook: false,
  });
  assert.equal(second.acquired, false);
  assert.equal(second.holderPid, 1111);

  first.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireGlobalInstanceLock recovers stale lock when holder pid is dead (ESRCH)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-global-lock-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'instance.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, startedAt: new Date().toISOString() }), 'utf8');

  const result = acquireGlobalInstanceLock({
    lockPath,
    pid: 3333,
    isPidAlive: (pid) => (pid === 99999 ? 'dead' : 'alive'),
    registerExitHook: false,
  });
  assert.equal(result.acquired, true);
  const payload = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(payload.pid, 3333);
  result.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireGlobalInstanceLock release does not remove a lock owned by another pid', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-global-lock-owner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'instance.lock');

  const first = acquireGlobalInstanceLock({
    lockPath,
    pid: 4444,
    isPidAlive: () => 'alive',
    registerExitHook: false,
  });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 5555, startedAt: new Date().toISOString() }), 'utf8');
  first.release();
  assert.equal(fs.existsSync(lockPath), true);
});

test('acquireGlobalInstanceLock recovers old corrupt lock (>5000ms) but respects fresh corrupt lock', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-global-lock-corrupt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'instance.lock');
  fs.writeFileSync(lockPath, '{not-valid-json', 'utf8');

  const now = Date.now();
  fs.utimesSync(lockPath, new Date(now - 1000), new Date(now - 1000));
  const fresh = acquireGlobalInstanceLock({
    lockPath,
    pid: 6666,
    nowMs: () => now,
    registerExitHook: false,
  });
  assert.equal(fresh.acquired, false);

  fs.utimesSync(lockPath, new Date(now - 6000), new Date(now - 6000));
  const stale = acquireGlobalInstanceLock({
    lockPath,
    pid: 6666,
    nowMs: () => now,
    registerExitHook: false,
  });
  assert.equal(stale.acquired, true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 6666);
  stale.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireGlobalInstanceLock release removes process exit listener when registerExitHook is enabled', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-global-lock-listener-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'instance.lock');

  const before = process.listenerCount('exit');
  const lock = acquireGlobalInstanceLock({
    lockPath,
    pid: 7777,
    registerExitHook: true,
  });
  assert.equal(lock.acquired, true);
  assert.equal(process.listenerCount('exit'), before + 1);

  lock.release();
  assert.equal(process.listenerCount('exit'), before);
  assert.equal(fs.existsSync(lockPath), false);
});
