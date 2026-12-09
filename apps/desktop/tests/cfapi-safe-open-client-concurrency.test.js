'use strict';
// Concurrency failure model for the safe-open helper client: five simultaneous
// opens of the same synthetic TEMP file with independent fake children must
// not cross responses, leak handles, or let one timeout cancel the others.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');

function routedChild(index, { silent = false, staggerMs = 0 } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = {};
  const body = Buffer.from(`body-${index}`);
  const child = {
    stdin, stdout, stderr,
    killCalls: 0,
    kill() { child.killCalls++; return true; },
    on(event, listener) { (listeners[event] ??= []).push(listener); return this; },
  };
  stdin.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('"relPath"') && !silent) {
      setTimeout(() => {
        stdout.write(Buffer.from(`${JSON.stringify({ v: 1, size: body.length, id: `child-${index}` })}\n`));
        stdout.write(body);
      }, staggerMs);
    }
    if (text.includes('VERIFY')) stderr.write('TELEVAULT-VERIFY ok\n');
  });
  return child;
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function timerHandleCount() {
  return process._getActiveHandles()
    .filter((handle) => handle.constructor && handle.constructor.name === 'Timeout').length;
}

function makeFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-safeopen-concurrency-'));
  const target = path.join(dir, 'shared.bin');
  fs.writeFileSync(target, 'synthetic-body-shared');
  return { dir, target };
}

test('concorrência: 5 verifies simultâneos do mesmo arquivo não cruzam respostas nem vazam handles', async () => {
  const { dir, target } = makeFile();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const timersBefore = timerHandleCount();
  try {
    const children = Array.from({ length: 5 }, (_unused, index) => routedChild(index, { staggerMs: (4 - index) * 15 }));
    let nextChild = 0;
    const safeOpen = createNativeSafeOpen({
      helperPath: 'fake-helper.exe',
      existsSync: () => true,
      spawnImpl: () => children[nextChild++],
      timeoutMs: 5000,
    });
    const opened = await Promise.all(Array.from({ length: 5 }, () => safeOpen(dir, target)));
    const bodies = await Promise.all(opened.map((entry) => collectStream(entry.stream)));
    for (let index = 0; index < 5; index++) {
      assert.equal(bodies[index].toString('utf8'), `body-${index}`, `resposta ${index} cruzou para outro filho`);
      assert.equal(await opened[index].verifyUnchanged(), true);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const child of children) {
      assert.ok(child.killCalls >= 1, 'close de cada body deve matar o próprio filho');
    }
    assert.ok(timerHandleCount() <= timersBefore + 1, `timers vazaram: antes=${timersBefore} depois=${timerHandleCount()}`);
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concorrência: timeout de um filho silencioso não cancela os outros quatro', async () => {
  const { dir, target } = makeFile();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const children = Array.from({ length: 5 }, (_unused, index) => routedChild(index, {
      silent: index === 2,
      staggerMs: index * 10,
    }));
    let nextChild = 0;
    const safeOpen = createNativeSafeOpen({
      helperPath: 'fake-helper.exe',
      existsSync: () => true,
      spawnImpl: () => children[nextChild++],
      timeoutMs: 150,
    });
    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => safeOpen(dir, target)));
    assert.equal(settled[2].status, 'rejected');
    assert.equal(settled[2].reason.code, 'headless-safe-open-capability-unavailable');
    assert.match(settled[2].reason.message, /timeout/);
    assert.equal(children[2].killCalls, 1, 'filho silencioso morto exatamente uma vez pelo timeout');

    for (let index = 0; index < 5; index++) {
      if (index === 2) continue;
      assert.equal(settled[index].status, 'fulfilled', `filho ${index} foi cancelado pelo timeout vizinho`);
      const opened = settled[index].value;
      assert.equal((await collectStream(opened.stream)).toString('utf8'), `body-${index}`);
      assert.equal(await opened.verifyUnchanged(), true, `verify ${index} intacto`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
