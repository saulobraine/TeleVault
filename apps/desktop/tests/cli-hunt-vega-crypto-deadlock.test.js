'use strict';
// Deadlock probe (joint diagnosis): crypto licenses are held across the whole
// uploadEncryptedParts call, which itself waits for an upload slot. With
// transfers=4: 8 licenses held by PUTs parked waiting for slots=4 — new PUTs
// can never encrypt, and parked PUTs never release their license. Reproduces
// the retained-license chain with the REAL UploadPool + ordering of put.ts.
// TEMP/fakes only; no product code changed by this probe.

const test = require('node:test');
const assert = require('node:assert/strict');
const { UploadPool } = require('../src/webdav/upload-pool');

async function tick(ms = 30) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test('deadlock: licencas retidas durante envio bloqueiam novas cifragens', async (t) => {
  const pool = new UploadPool(4, () => {});
  assert.equal(pool.cryptoLimit, 8);
  assert.equal(pool.maxUploads, 4);

  // Simulate put.ts order per PUT:
  //   releaseCrypto = await acquireCrypto()
  //   await receiveAndEncryptPut(...)          (releases nothing)
  //   try { await uploadEncryptedParts(...) }  (waits for upload slot)
  //   finally { releaseCrypto() }              (only here)
  // uploadEncryptedParts first acquires a slot (max 4), then sends parts.
  const startedEncrypt = [];
  const sent = [];
  let releaseSend;
  const sendGate = new Promise((resolve) => { releaseSend = resolve; });

  async function fakePut(id) {
    const releaseCrypto = await pool.acquireCrypto();
    startedEncrypt.push(id);
    try {
      // receiveAndEncryptPut: instant in this fake.
      // uploadEncryptedParts: acquire slot, then send (gated).
      const slot = await pool.acquire();
      try {
        await sendGate;
        sent.push(id);
      } finally {
        pool.release(slot);
      }
    } finally {
      releaseCrypto();
    }
  }

  const puts = [];
  for (let i = 0; i < 12; i += 1) puts.push(fakePut(i));
  await tick(120);

  t.diagnostic(
    `cryptoInFlight=${pool.cryptoInFlight} slotQueue=${pool.queue.length} `
    + `startedEncrypt=${JSON.stringify(startedEncrypt)} sent=${JSON.stringify(sent)}`,
  );

  // Proven deadlock shape: 8 licenses held, 4 slots held sending, 4 PUTs
  // already encrypted waiting for slots, PUTs 8..11 never start encrypting.
  assert.equal(pool.cryptoInFlight, 8, 'todas as licencas retidas durante o envio');
  assert.equal(pool.queue.length, 4, '4 PUTs cifrados esperando slot (slots=4 ocupados enviando)');
  assert.equal(startedEncrypt.length, 8, `PUTs >=8 nunca cifram: ${JSON.stringify(startedEncrypt)}`);
  assert.deepEqual(sent, [], 'nenhum envio concluiu com o gate fechado');

  releaseSend();
  await Promise.all(puts);
  assert.equal(pool.cryptoInFlight, 0, 'licencas vazaram');
  assert.equal(sent.length, 12);
  t.diagnostic(`pos-release: sent=${sent.length} cryptoInFlight=${pool.cryptoInFlight}`);
});

test('correcao minima: liberar cripto ao fim da cifra (antes do slot) destrava a fila', async (t) => {
  const pool = new UploadPool(4, () => {});
  let releaseSend;
  const sendGate = new Promise((resolve) => { releaseSend = resolve; });
  const startedEncrypt = [];
  const sent = [];

  async function fakePutFixed(id) {
    const releaseCrypto = await pool.acquireCrypto();
    startedEncrypt.push(id);
    // receiveAndEncryptPut ends:
    releaseCrypto();
    const slot = await pool.acquire();
    try {
      await sendGate;
      sent.push(id);
    } finally {
      pool.release(slot);
    }
  }

  const puts = [];
  for (let i = 0; i < 12; i += 1) puts.push(fakePutFixed(i));
  await tick(120);
  t.diagnostic(
    `cryptoInFlight=${pool.cryptoInFlight} slotQueue=${pool.queue.length} `
    + `startedEncrypt=${startedEncrypt.length} sent=${JSON.stringify(sent)}`,
  );
  // With early release, encryption is never the bottleneck: all 12 encrypt,
  // only the 4 upload slots serialize the sends.
  assert.equal(startedEncrypt.length, 12);
  assert.equal(pool.cryptoInFlight, 0);
  assert.equal(pool.queue.length, 8, '8 PUTs cifrados esperando slot (slots=4 ocupados enviando)');
  releaseSend();
  await Promise.all(puts);
  assert.equal(sent.length, 12);
});
