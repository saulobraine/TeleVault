'use strict';

/**
 * The per-part retry channel must exist end to end and must never lie.
 *
 * Repair path: the renderer called `retentarParteTransferencia`, but the channel
 * was absent from preload's allow-list and from the IPC handler table, so the
 * click did nothing while the view still toasted "solicitado". Because there is
 * no isolated-part retry in the backend (a part failure aborts the whole PUT and
 * its temp files are deleted), the honest answer is an explicit error, never a
 * success envelope.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('preload allow-lists the retry channel', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'preload.ts'), 'utf8');
  assert.match(preload, /'retentarParteTransferencia'/, 'channel must be reachable from the renderer');
});

test('preload registers pause, resume, cancel and retry together', () => {
  const preload = fs.readFileSync(path.join(ROOT, 'preload.ts'), 'utf8');
  const block = preload.slice(preload.indexOf('INVOKE_CHANNELS'), preload.indexOf('EVENT_BINDINGS'));
  for (const channel of ['pausarTransferencia', 'retomarTransferencia', 'cancelarTransferencia', 'retentarParteTransferencia']) {
    assert.ok(block.includes(`'${channel}'`), `${channel} must sit in INVOKE_CHANNELS`);
  }
});

test('ipc-handlers registers the retry channel', () => {
  const handlers = fs.readFileSync(path.join(ROOT, 'src/main/ipc/ipc-handlers.ts'), 'utf8');
  assert.match(handlers, /register\('retentarParteTransferencia'/, 'handler must be registered');
});

// ---- handler behaviour -------------------------------------------------

/** Minimal IpcContext: only `engine.server` is read by the handler. */
function ctxWithServer(server) {
  return { engine: { server } };
}

test('a part that cannot be retried answers ok:false with an explanation', async () => {
  const { handleRetentarParteTransferencia } = require('../src/main/ipc/system-actions');
  const server = { retryTransferPart: () => false };
  const res = await handleRetentarParteTransferencia(ctxWithServer(server), 'transfer-1', 3);
  assert.equal(res.ok, false, 'must not claim success');
  assert.match(res.error, /não está mais ativa/);
});

test('a server without per-part retry reports the unsupported operation', async () => {
  const { handleRetentarParteTransferencia } = require('../src/main/ipc/system-actions');
  const res = await handleRetentarParteTransferencia(ctxWithServer({}), 'transfer-1', 0);
  assert.equal(res.ok, false);
  assert.match(res.error, /não é suportado/);
  assert.match(res.error, /checkpoint/);
});

test('a detached server also answers ok:false instead of throwing', async () => {
  const { handleRetentarParteTransferencia } = require('../src/main/ipc/system-actions');
  const res = await handleRetentarParteTransferencia(ctxWithServer(null), 'transfer-1', 0);
  assert.equal(res.ok, false);
});

test('an invalid part index is rejected before touching the server', async () => {
  const { handleRetentarParteTransferencia } = require('../src/main/ipc/system-actions');
  const ctx = ctxWithServer({ retryTransferPart: () => { throw new Error('must not be called'); } });
  for (const bad of [-1, 1.5, Number.NaN]) {
    const res = await handleRetentarParteTransferencia(ctx, 'transfer-1', bad);
    assert.equal(res.ok, false);
    assert.match(res.error, /inválido/);
  }
});

test('a supported retry answers ok:true only when the server confirms it', async () => {
  const { handleRetentarParteTransferencia } = require('../src/main/ipc/system-actions');
  const seen = [];
  const server = { retryTransferPart: (id, partIndex) => { seen.push([id, partIndex]); return true; } };
  const res = await handleRetentarParteTransferencia(ctxWithServer(server), 'transfer-9', 2);
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(seen, [['transfer-9', 2]]);
});

test('the renderer only toasts success after a non-null call result', () => {
  const view = fs.readFileSync(path.join(ROOT, 'renderer/modules/transfers-view.ts'), 'utf8');
  const start = view.indexOf('private async _retryPart');
  const body = view.slice(start, view.indexOf('_togglePauseTransfer', start));
  assert.ok(
    body.includes('if (res === null)'),
    'must branch on failure before showing a success toast',
  );
  assert.ok(!/solicitado/.test(body), 'the unconditional "solicitado" toast must be gone');
});
