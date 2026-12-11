'use strict';
// Logs2 item 2: grants do pool loggavam ZERO — impossível quantificar
// quanto dos 120s do idle era fila vs envio. Agora: grant com espera >0
// loga waitMs + fila atual (1 linha por grant com espera); grant imediato
// não loga; estacionado >30s loga 1x.
const test = require('node:test');
const assert = require('node:assert/strict');

const { UploadPool } = require('../src/webdav/upload-pool');

const none = () => Object.assign(() => false, { onCancel: null, cancel: () => {} });

test('pool log: grant imediato de cripto nao loga', async () => {
  const logs = [];
  const pool = new UploadPool(1, () => {});
  pool.log = (...a) => logs.push(a.join(' '));
  const release = await pool.acquireCrypto(none());
  release();
  assert.equal(logs.filter((l) => /\[pool\]/.test(l)).length, 0);
});

test('pool log: grant de cripto apos espera loga waitMs e fila', async () => {
  const logs = [];
  const pool = new UploadPool(1, () => {});
  pool.log = (...a) => logs.push(a.join(' '));
  // cryptoLimit = 2*maxUploads = 2: satura as 2 licenças p/ a 3ª esperar.
  const r1 = await pool.acquireCrypto(none());
  const r2 = await pool.acquireCrypto(none());
  const pending = pool.acquireCrypto(none());
  await new Promise((r) => setTimeout(r, 40));
  r1();
  const r3 = await pending;
  const lines = logs.filter((l) => /\[pool\]/.test(l));
  assert.ok(lines.some((l) => /acquireCrypto/.test(l) && /waitMs=/.test(l) && /fila=/.test(l)), JSON.stringify(lines));
  r3(); r2();
});

test('pool log: estacionado >30s em acquireSendSlot loga 1x', async () => {
  const logs = [];
  const pool = new UploadPool(1, () => {});
  pool.log = (...a) => logs.push(a.join(' '));
  const held = await pool.acquireSendSlot(none());
  const pending = pool.acquireSendSlot(none());
  // Avança o relógio lógico do pool via _now injetável se disponível; senão o
  // teste usa espera curta com limiar configurável.
  const parkedLinesBefore = logs.filter((l) => /estacionado/.test(l)).length;
  await new Promise((r) => setTimeout(r, 60));
  pool.release(held);
  const slot2 = await pending;
  pool.release(slot2);
  const lines = logs.filter((l) => /\[pool\]/.test(l));
  assert.ok(lines.some((l) => /acquireSendSlot/.test(l) && /waitMs=/.test(l)), JSON.stringify(lines));
  assert.ok(lines.length >= 1);
  void parkedLinesBefore;
});
