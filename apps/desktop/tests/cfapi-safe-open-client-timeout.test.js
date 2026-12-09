'use strict';
// Timeout failure model for the safe-open helper client with a silent fake
// child: typed single rejection, exactly one kill, and late stdout after the
// timeout must not crash, double-write, or kill again. Fakes only.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { openSafeFileViaHelper } = require('../src/cfapi/safe-open-helper-client');

const SAFE_ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';
const SAFE_FILE = path.join(SAFE_ROOT, 'a.txt');

function silentChild() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = {};
  const child = {
    stdin, stdout, stderr,
    killCalls: 0,
    kill() { child.killCalls++; return true; },
    on(event, listener) { (listeners[event] ??= []).push(listener); return this; },
    emitExit(code) { for (const listener of [...(listeners.exit || [])]) listener(code); },
  };
  return child;
}

function configFor(child, extra = {}) {
  return {
    helperPath: 'fake-helper.exe',
    canonicalRoot: SAFE_ROOT,
    existsSync: () => true,
    spawnImpl: () => child,
    ...extra,
  };
}

function headerLine(size) {
  return Buffer.from(`${JSON.stringify({ v: 1, size, id: 'fake' })}\n`);
}

test('timeout: filho silencioso rejeita tipado uma vez e kill acontece exatamente uma vez', async () => {
  const child = silentChild();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let settlements = 0;
    const pending = openSafeFileViaHelper(configFor(child, { timeoutMs: 120 }), SAFE_FILE);
    pending.then(() => { settlements++; }, () => { settlements++; });
    await assert.rejects(
      pending,
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && error.message === 'safe-open helper unavailable: timeout',
    );
    assert.equal(child.killCalls, 1, 'timeout deve matar o filho exatamente uma vez');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(child.killCalls, 1, 'nenhum kill/dupla falha depois do timeout');
    assert.equal(settlements, 1, 'rejeição única');
    assert.deepEqual(unhandled, [], 'nenhuma unhandled rejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('timeout: stdout tardio após a rejeição não crasha, não reescreve e não mata de novo', async () => {
  const child = silentChild();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let settlements = 0;
    const pending = openSafeFileViaHelper(configFor(child, { timeoutMs: 120 }), SAFE_FILE);
    pending.then(() => { settlements++; }, () => { settlements++; });
    await assert.rejects(pending, (error) => error.message === 'safe-open helper unavailable: timeout');
    assert.equal(child.killCalls, 1);

    // Late producer output after the timeout: header, body, verify ok, EOF, exit.
    child.stdout.write(headerLine(3));
    child.stdout.write(Buffer.from('abc'));
    child.stderr.write('TELEVAULT-VERIFY ok\n');
    child.stdout.end();
    child.emitExit(0);

    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(settlements, 1, 'stdout tardio não resolve nem rejeita de novo');
    assert.equal(child.killCalls, 1, 'stdout tardio não dispara um segundo kill');
    assert.deepEqual(unhandled, [], 'stdout tardio não gera unhandled rejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
