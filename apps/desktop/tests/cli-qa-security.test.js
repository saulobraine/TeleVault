'use strict';
// QA de segurança dos helpers da CLI (Vektor): profile-helper fecha a porta em
// EOF/timeout/exit!=0/bad-json/incompleto, e o safe-open fecha a porta em
// bad-header/header-too-large/timeout/EOF/exit no meio do corpo — sempre antes
// de qualquer commit. Spawn real só com binário node + scripts sintéticos TEMP.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { readInstalledProfileViaHelper } = require('../scripts/profile-helper-client');
const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
const {
  openSafeFileViaHelper,
  SafeOpenHelperUnavailableError,
} = require('../src/cfapi/safe-open-helper-client');

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const VALID_PAYLOAD = {
  apiId: 7,
  apiHash: 'hash-sintetico',
  session: 'sessao-sintetica',
  channel: { id: '1', hash: '2' },
  masterKeyBase64: Buffer.alloc(32, 5).toString('base64'),
  syncRootPath: 'C:\\Root',
};

function injectedProfileHelper(run) {
  return readInstalledProfileViaHelper({
    electronBinary: 'electron-fake',
    appEntry: 'main.js',
    sourceProfile: 'C:\\Profile',
    run,
  });
}

test('profile helper: spawn que lança vira spawn-failed tipado', async () => {
  const result = await injectedProfileHelper(async () => { throw new Error('ENOENT'); });
  assert.deepEqual(result, { ok: false, reason: 'profile-helper-spawn-failed' });
});

test('profile helper: code null (kill/timeout simulado) vira failed', async () => {
  const result = await injectedProfileHelper(async () => ({ code: null, stdout: '', stderr: '' }));
  assert.deepEqual(result, { ok: false, reason: 'profile-helper-failed' });
});

test('profile helper: EOF limpo sem payload vira empty', async () => {
  const result = await injectedProfileHelper(async () => ({ code: 0, stdout: '\n\n', stderr: '' }));
  assert.deepEqual(result, { ok: false, reason: 'profile-helper-empty' });
});

test('profile helper: payload sem session é incompleto e fecha a porta', async () => {
  const result = await injectedProfileHelper(async () => ({
    code: 0,
    stdout: `${JSON.stringify({ ok: true, payload: { ...VALID_PAYLOAD, session: '' } })}\n`,
    stderr: '',
  }));
  assert.deepEqual(result, { ok: false, reason: 'profile-helper-incomplete' });
});

test('profile helper: payload sem channel é incompleto e fecha a porta', async () => {
  const { channel, ...withoutChannel } = VALID_PAYLOAD;
  const result = await injectedProfileHelper(async () => ({
    code: 0,
    stdout: `${JSON.stringify({ ok: true, payload: withoutChannel })}\n`,
    stderr: '',
  }));
  assert.deepEqual(result, { ok: false, reason: 'profile-helper-incomplete' });
});

// --- Spawn real (spawnOnce) com node como "binário" e script sintético ---

function writeHelperScript(dir, name, source) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, source);
  return scriptPath;
}

function realProfileHelper(scriptPath, timeoutMs) {
  return readInstalledProfileViaHelper({
    electronBinary: process.execPath,
    appEntry: scriptPath,
    sourceProfile: 'C:\\Profile',
    timeoutMs,
  });
}

test('profile helper spawn real: payload válido devolve credenciais tipadas', async () => {
  const dir = makeTemp('tv-cli-qa-profile-real-');
  try {
    const payloadLine = JSON.stringify({ ok: true, payload: VALID_PAYLOAD });
    const script = writeHelperScript(dir, 'helper-ok.js', `console.log(${JSON.stringify(payloadLine)});\n`);
    const result = await realProfileHelper(script, 15_000);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.creds.apiId, 7);
    assert.equal(result.creds.masterKey.length, 32);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('profile helper spawn real: exit 3 vira failed mesmo com stdout válido', async () => {
  const dir = makeTemp('tv-cli-qa-profile-exit-');
  try {
    const payloadLine = JSON.stringify({ ok: true, payload: VALID_PAYLOAD });
    const script = writeHelperScript(
      dir,
      'helper-exit.js',
      `console.log(${JSON.stringify(payloadLine)});\nprocess.exit(3);\n`,
    );
    const result = await realProfileHelper(script, 15_000);
    assert.deepEqual(result, { ok: false, reason: 'profile-helper-failed' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('profile helper spawn real: stdout lixo vira bad-json', async () => {
  const dir = makeTemp('tv-cli-qa-profile-garbage-');
  try {
    const script = writeHelperScript(dir, 'helper-garbage.js', "console.log('lixo-do-helper');\n");
    const result = await realProfileHelper(script, 15_000);
    assert.deepEqual(result, { ok: false, reason: 'profile-helper-bad-json' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('profile helper spawn real: EOF sem saída vira empty', async () => {
  const dir = makeTemp('tv-cli-qa-profile-eof-');
  try {
    const script = writeHelperScript(dir, 'helper-eof.js', '// nada a imprimir\n');
    const result = await realProfileHelper(script, 15_000);
    assert.deepEqual(result, { ok: false, reason: 'profile-helper-empty' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('profile helper spawn real: helper que dorme estoura timeoutMs curto e falha rápido', async () => {
  const dir = makeTemp('tv-cli-qa-profile-timeout-');
  try {
    const script = writeHelperScript(dir, 'helper-sleep.js', 'setTimeout(() => {}, 10000);\n');
    const startedAt = Date.now();
    const result = await realProfileHelper(script, 250);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'profile-helper-failed');
    assert.ok(elapsedMs < 2_500, `timeout deveria matar o helper rápido; levou ${elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Safe-open: filho fake com controle de header/corpo/exit ---

const SAFE_ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';
const SAFE_FILE = path.join(SAFE_ROOT, 'docs', 'a.txt');

function fakeSafeOpenChild(behavior) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = {};
  const child = {
    stdin, stdout, stderr,
    kill() { return true; },
    on(event, listener) { (listeners[event] ??= []).push(listener); return this; },
    emitExit(code) {
      for (const listener of listeners.exit ?? []) listener(code);
    },
  };
  stdin.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('"relPath"')) behavior.onRequest?.(child);
    if (text.includes('VERIFY')) behavior.onVerify?.(child);
  });
  return child;
}

function safeOpenConfig(child, extra = {}) {
  return {
    helperPath: 'fake-helper.exe',
    canonicalRoot: SAFE_ROOT,
    existsSync: () => true,
    spawnImpl: () => child,
    ...extra,
  };
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function isUnavailableWith(reasonPattern) {
  return (error) => error instanceof SafeOpenHelperUnavailableError
    && error.code === 'headless-safe-open-capability-unavailable'
    && reasonPattern.test(error.message);
}

test('safe-open: header não-JSON rejeita antes de resolver com bad-header', async () => {
  const child = fakeSafeOpenChild({
    onRequest: (c) => c.stdout.write(Buffer.from('HELLO\n')),
  });
  await assert.rejects(
    () => openSafeFileViaHelper(safeOpenConfig(child), SAFE_FILE),
    isUnavailableWith(/bad-header/),
  );
});

test('safe-open: header com versão errada rejeita com bad-header', async () => {
  const child = fakeSafeOpenChild({
    onRequest: (c) => c.stdout.write(Buffer.from(`${JSON.stringify({ v: 2, size: 1, id: 'x' })}\n`)),
  });
  await assert.rejects(
    () => openSafeFileViaHelper(safeOpenConfig(child), SAFE_FILE),
    isUnavailableWith(/bad-header/),
  );
});

test('safe-open: header com size negativo rejeita com bad-header', async () => {
  const child = fakeSafeOpenChild({
    onRequest: (c) => c.stdout.write(Buffer.from(`${JSON.stringify({ v: 1, size: -1, id: 'x' })}\n`)),
  });
  await assert.rejects(
    () => openSafeFileViaHelper(safeOpenConfig(child), SAFE_FILE),
    isUnavailableWith(/bad-header/),
  );
});

test('safe-open: header maior que 4096 sem newline rejeita com header-too-large', async () => {
  const child = fakeSafeOpenChild({
    onRequest: (c) => c.stdout.write(Buffer.alloc(5000, 0x61)),
  });
  await assert.rejects(
    () => openSafeFileViaHelper(safeOpenConfig(child), SAFE_FILE),
    isUnavailableWith(/header-too-large/),
  );
});

test('safe-open: helper silencioso estoura timeoutMs e rejeita com timeout', async () => {
  const child = fakeSafeOpenChild({ onRequest: () => {} });
  const startedAt = Date.now();
  await assert.rejects(
    () => openSafeFileViaHelper(safeOpenConfig(child, { timeoutMs: 120 }), SAFE_FILE),
    isUnavailableWith(/timeout/),
  );
  assert.ok(Date.now() - startedAt < 2_500, 'o timeout do safe-open deve disparar rápido');
});

test('safe-open: EOF antes do VERIFY derruba o stream e verifyUnchanged=false', async () => {
  const child = fakeSafeOpenChild({
    onRequest: (c) => {
      c.stdout.write(Buffer.from(`${JSON.stringify({ v: 1, size: 3, id: 'x' })}\n`));
      c.stdout.write(Buffer.from('abc'));
      c.stdout.end();
    },
  });
  const safeOpen = createNativeSafeOpen(safeOpenConfig(child));
  const opened = await safeOpen(SAFE_ROOT, SAFE_FILE);
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
  assert.equal(await opened.verifyUnchanged(), false, 'EOF sem VERIFY nunca pode verificar');
});

test('safe-open: exit!=0 no meio do corpo derruba o stream e verifyUnchanged=false', async () => {
  const child = fakeSafeOpenChild({
    onRequest: (c) => {
      c.stdout.write(Buffer.from(`${JSON.stringify({ v: 1, size: 10, id: 'x' })}\n`));
      c.stdout.write(Buffer.from('abc'));
      setImmediate(() => c.emitExit(7));
    },
  });
  const safeOpen = createNativeSafeOpen(safeOpenConfig(child));
  const opened = await safeOpen(SAFE_ROOT, SAFE_FILE);
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
  assert.equal(await opened.verifyUnchanged(), false, 'exit!=0 nunca pode verificar');
});

test('safe-open: caminho fora da raiz rejeita sem spawnar o helper', async () => {
  let spawnCalls = 0;
  const outside = process.platform === 'win32' ? 'D:\\Fora\\a.txt' : '/fora/a.txt';
  await assert.rejects(
    async () => openSafeFileViaHelper({
      helperPath: 'fake-helper.exe',
      canonicalRoot: SAFE_ROOT,
      existsSync: () => true,
      spawnImpl: () => { spawnCalls++; throw new Error('must not spawn'); },
    }, outside),
    isUnavailableWith(/path-outside-root/),
  );
  assert.equal(spawnCalls, 0);
});
