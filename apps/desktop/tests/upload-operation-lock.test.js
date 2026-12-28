'use strict';
// Regressao do lock cross-process de PUT (src/webdav/upload-operation-lock).
// O contrato tem tres guardas: (a) falha transitoria da recuperacao de lock
// obsoleto insiste ate o deadline em vez de abortar; (b) falha permanente
// surface o erro tipado so no deadline; (c) lock de dono vivo nunca e roubado.
// A primitiva de kernel mutex e injetada via seam (SOLID D), sem spawn real.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { acquireUploadOperationLock } = require('../src/webdav/upload-operation-lock');

function rmrf(dir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      const until = Date.now() + 50 * (attempt + 1);
      while (Date.now() < until) { /* settle spin */ }
    }
  }
}

function makeLockDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-upload-lock-'));
  t.after(() => rmrf(dir));
  return dir;
}

function writeOwnerToken(lockPath, owner) {
  const token = `${owner.pid}:${crypto.randomUUID()}:${owner.timestamp}`;
  fs.writeFileSync(lockPath, token, 'utf8');
  return token;
}

function staleTimestamp() {
  return Date.now() - 5000;
}

test('recuperacao: falha transitoria do mutex e repetida ate o deadline (nao aborta)', async (t) => {
  const dir = makeLockDir(t);
  const lockPath = path.join(dir, 'file.lock');
  writeOwnerToken(lockPath, { pid: 900001, timestamp: staleTimestamp() });
  let recoveryCalls = 0;
  const deps = {
    processIsAlive: () => false,
    acquisitionTimeoutMs: 2000,
    retryEveryMs: 10,
    acquireRecoveryMutex: async () => {
      recoveryCalls += 1;
      if (recoveryCalls === 1) {
        throw Object.assign(new Error('mutex de recuperacao ocupado'), { code: 'EUPLOADLOCKUNAVAILABLE' });
      }
      return async () => {};
    },
  };

  const release = await acquireUploadOperationLock(lockPath, '/transient.bin', deps);
  assert.ok(recoveryCalls >= 2, `recuperacao deve tentar de novo apos falha transitoria; chamadas=${recoveryCalls}`);
  await release();
  assert.equal(fs.existsSync(lockPath), false, 'release remove o lock');
});

test('recuperacao: falha permanente surface EUPLOADLOCKUNAVAILABLE tipado so no deadline', async (t) => {
  const dir = makeLockDir(t);
  const lockPath = path.join(dir, 'file.lock');
  writeOwnerToken(lockPath, { pid: 900002, timestamp: staleTimestamp() });
  let recoveryCalls = 0;
  let fakeNow = Date.now();
  const startedAt = fakeNow;
  const deps = {
    processIsAlive: () => false,
    acquisitionTimeoutMs: 120,
    retryEveryMs: 20,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    acquireRecoveryMutex: async () => {
      recoveryCalls += 1;
      throw Object.assign(new Error('falha permanente de recuperacao'), { code: 'EUPLOADLOCKUNAVAILABLE' });
    },
  };

  await assert.rejects(
    acquireUploadOperationLock(lockPath, '/permanent.bin', deps),
    (error) => error && error.code === 'EUPLOADLOCKUNAVAILABLE',
  );
  const elapsed = fakeNow - startedAt;
  assert.ok(recoveryCalls >= 2, `deve insistir ate o deadline; chamadas=${recoveryCalls}`);
  assert.ok(elapsed >= 100, `erro so deve surgir no deadline; elapsed=${elapsed}ms`);
  assert.equal(fs.existsSync(lockPath), true, 'lock preservado por seguranca');
});

test('recuperacao: falha permanente aplica backoff progressivo e teto de tentativas', async (t) => {
  const dir = makeLockDir(t);
  const lockPath = path.join(dir, 'file.lock');
  writeOwnerToken(lockPath, { pid: 900004, timestamp: staleTimestamp() });
  let recoveryCalls = 0;
  const waits = [];
  const deps = {
    processIsAlive: () => false,
    acquisitionTimeoutMs: 2000,
    retryEveryMs: 10,
    maxRecoveryAttempts: 5,
    sleep: async (durationMs) => {
      waits.push(durationMs);
      await new Promise((resolve) => setTimeout(resolve, durationMs));
    },
    acquireRecoveryMutex: async () => {
      recoveryCalls += 1;
      throw Object.assign(new Error('falha permanente de recuperacao'), { code: 'EUPLOADLOCKUNAVAILABLE' });
    },
  };

  await assert.rejects(
    acquireUploadOperationLock(lockPath, '/backoff.bin', deps),
    (error) => error && error.code === 'EUPLOADLOCKUNAVAILABLE',
  );
  assert.equal(recoveryCalls, 5, `teto de tentativas deve parar em 5; chamadas=${recoveryCalls}`);
  assert.deepEqual(waits, [10, 20, 40, 80], `backoff progressivo esperado; esperas=${JSON.stringify(waits)}`);
});

test('recuperacao: sequencia transitoria EUPLOADINPROGRESS acima do teto ainda converge', async (t) => {
  const dir = makeLockDir(t);
  const lockPath = path.join(dir, 'file.lock');
  writeOwnerToken(lockPath, { pid: 900005, timestamp: staleTimestamp() });
  let recoveryCalls = 0;
  let fakeNow = Date.now();
  const deps = {
    processIsAlive: () => false,
    acquisitionTimeoutMs: 2000,
    retryEveryMs: 5,
    maxRecoveryAttempts: 5,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    acquireRecoveryMutex: async () => {
      recoveryCalls += 1;
      if (recoveryCalls <= 12) {
        throw Object.assign(new Error('mutex ocupado'), { code: 'EUPLOADINPROGRESS' });
      }
      return async () => {};
    },
  };

  const release = await acquireUploadOperationLock(lockPath, '/above-cap.bin', deps);
  assert.ok(recoveryCalls >= 13, `transitorio deve convergir acima do teto; chamadas=${recoveryCalls}`);
  await release();
  assert.equal(fs.existsSync(lockPath), false, 'release remove o lock');
});

test('recuperacao: erro tipado sobrevive quando iteracao posterior devolve EUPLOADINPROGRESS', async (t) => {
  const dir = makeLockDir(t);
  const lockPath = path.join(dir, 'file.lock');
  writeOwnerToken(lockPath, { pid: 900003, timestamp: staleTimestamp() });
  let recoveryCalls = 0;
  let fakeNow = Date.now();
  const deps = {
    processIsAlive: () => false,
    acquisitionTimeoutMs: 120,
    retryEveryMs: 20,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
    acquireRecoveryMutex: async () => {
      recoveryCalls += 1;
      if (recoveryCalls === 1) {
        throw Object.assign(new Error('falha real de recuperacao'), { code: 'EUPLOADLOCKUNAVAILABLE' });
      }
      throw Object.assign(new Error('mutex ocupado'), { code: 'EUPLOADINPROGRESS' });
    },
  };

  await assert.rejects(
    acquireUploadOperationLock(lockPath, '/preserve.bin', deps),
    (error) => error && error.code === 'EUPLOADLOCKUNAVAILABLE',
  );
  assert.ok(recoveryCalls >= 2, `deve ter iterado apos a falha real; chamadas=${recoveryCalls}`);
});

test('recuperacao: dono vivo nunca e roubado, mesmo com timestamp obsoleto', async (t) => {
  const dir = makeLockDir(t);
  const lockPath = path.join(dir, 'file.lock');
  const token = writeOwnerToken(lockPath, { pid: 424242, timestamp: staleTimestamp() });
  let recoveryCalls = 0;
  const deps = {
    processIsAlive: (pid) => pid === 424242,
    acquisitionTimeoutMs: 500,
    retryEveryMs: 10,
    acquireRecoveryMutex: async () => {
      recoveryCalls += 1;
      return async () => {};
    },
  };

  await assert.rejects(
    acquireUploadOperationLock(lockPath, '/live.bin', deps),
    (error) => error && error.code === 'EUPLOADINPROGRESS',
  );
  assert.equal(recoveryCalls, 0, 'mutex de recuperacao nem e acionado para dono vivo');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), token, 'lock do dono vivo permanece intacto');
});
