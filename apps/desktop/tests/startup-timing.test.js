'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createBoundedStartupFallback,
  measureStartupSync,
  monotonicNowMs,
  observeStartupPromise,
  observeStartupSignal,
  observePersistentStartupSignal,
} = require('../src/main/startup-timing');

test('fallback persiste logs anonimos com limite e permite limpeza', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-startup-fallback-')), 'diagnostics.log');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const fallback = createBoundedStartupFallback(file, 1024);
  fallback.log('[startup] stage=entrypoint event=start elapsedMs=0.0');
  fallback.log('[startup] stage=entrypoint event=end elapsedMs=1.0');
  assert.match(fs.readFileSync(file, 'utf8'), /stage=entrypoint event=start/);
  fallback.log(`oversize=${'x'.repeat(1200)}`);
  assert.ok(fs.statSync(file).size <= 1024);
  fallback.clear();
  assert.equal(fs.existsSync(file), false);
});

test('archiveAndClear preserva diagnostico, limpa apenas fallback proprio e nao sobrescreve destino', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-startup-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  const destination = path.join(dir, 'logs', 'startup-lock-123.log');
  fallback.log('[startup] stage=single-instance-lock event=end elapsedMs=1.0');
  assert.equal(fallback.archiveAndClear(destination), true);
  assert.equal(fs.existsSync(path.join(dir, 'fallback.log')), false);
  assert.match(fs.readFileSync(destination, 'utf8'), /single-instance-lock/);

  const second = createBoundedStartupFallback(path.join(dir, 'fallback-2.log'));
  second.log('[startup] stage=other-instance');
  assert.equal(second.archiveAndClear(destination), false);
  assert.equal(fs.existsSync(path.join(dir, 'fallback-2.log')), true);
  assert.match(fs.readFileSync(destination, 'utf8'), /single-instance-lock/);
});

test('measureStartupSync registra duracao e preserva retorno e erro', () => {
  const logs = [];
  assert.equal(measureStartupSync('sync-test', (line) => logs.push(line), () => 42), 42);
  assert.match(logs[0], /stage=sync-test event=start/);
  assert.match(logs[1], /stage=sync-test event=end elapsedMs=/);

  const secretMessage = 'sensitive profile path';
  assert.throws(
    () => measureStartupSync('sync-error', (line) => logs.push(line), () => { throw new TypeError(secretMessage); }),
    (error) => error.message === secretMessage,
  );
  assert.match(logs.at(-1), /event=error .*errorName=TypeError/);
  assert.doesNotMatch(logs.at(-1), /sensitive profile path/);
});

test('observeStartupPromise retorna a mesma promise e propaga resolve/rejeicao', async () => {
  const logs = [];
  const resolved = Promise.resolve('ok');
  assert.equal(observeStartupPromise('async-ok', (line) => logs.push(line), resolved), resolved);
  assert.equal(await resolved, 'ok');

  const failure = new Error('must remain propagated');
  const rejected = Promise.reject(failure);
  assert.equal(observeStartupPromise('async-error', (line) => logs.push(line), rejected), rejected);
  await assert.rejects(rejected, (error) => error === failure);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(logs.some((line) => /stage=async-ok event=end/.test(line)));
  assert.ok(logs.some((line) => /stage=async-error event=error .*errorName=Error/.test(line)));
  assert.ok(logs.every((line) => !line.includes('must remain propagated')));
});

test('observeStartupSignal registra timeout sem bloquear e registra conclusao tardia', async () => {
  const logs = [];
  let complete;
  let unsubscribed = false;
  observeStartupSignal('signal-test', (line) => logs.push(line), (done) => {
    complete = done;
    return () => { unsubscribed = true; };
  }, 5);
  assert.match(logs[0], /event=start/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(logs.some((line) => /event=timeout .*timeoutMs=5/.test(line)));
  assert.equal(unsubscribed, true);
  complete();
  assert.equal(logs.some((line) => /event=end/.test(line)), false);
});

test('observePersistentStartupSignal conserva readiness tardia após timeout e limpa ao concluir', async () => {
  const logs = [];
  let complete;
  let listenerActive = false;
  const dispose = observePersistentStartupSignal('late-renderer-ready', (line) => logs.push(line), (done) => {
    listenerActive = true;
    complete = done;
    return () => { listenerActive = false; };
  }, 5);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(logs.some((line) => /stage=late-renderer-ready event=timeout/.test(line)));
  assert.equal(listenerActive, true, 'diagnostic timeout must not remove the readiness listener');
  complete();
  assert.equal(listenerActive, false);
  assert.ok(logs.some((line) => /stage=late-renderer-ready event=end .*late=true/.test(line)));
  dispose();
});

test('monotonicNowMs fornece timestamp monotono numerico', () => {
  const before = monotonicNowMs();
  const after = monotonicNowMs();
  assert.equal(typeof after, 'number');
  assert.ok(after >= before);
});
