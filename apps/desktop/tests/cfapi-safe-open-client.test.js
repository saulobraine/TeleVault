'use strict';
// Focused: safe-open helper client idle timeout, stderr cap, kill-on-destroy.
// Fake stdio children only; no real helper binary, profile, or network.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { openSafeFileViaHelper } = require('../src/cfapi/safe-open-helper-client');

const SAFE_ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';
const SAFE_FILE = path.join(SAFE_ROOT, 'a.txt');

function fakeChild(behavior) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const listeners = {};
  const child = {
    stdin, stdout, stderr,
    killCalls: 0,
    kill() { child.killCalls++; return true; },
    on(event, listener) { (listeners[event] ??= []).push(listener); return this; },
  };
  stdin.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('"relPath"')) behavior.onRequest?.(child);
    if (text.includes('VERIFY')) behavior.onVerify?.(child);
  });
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

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function headerLine(size) {
  return Buffer.from(`${JSON.stringify({ v: 1, size, id: 'fake' })}\n`);
}

test('safe-open: body stall after the header times out by inactivity', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(10));
      c.stdout.write(Buffer.from('abc'));
      // Silence afterwards: no more body, no VERIFY. The cleared-after-header
      // timer used to hang here forever.
    },
  });
  const startedAt = Date.now();
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 150 }), SAFE_FILE);
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
  assert.ok(Date.now() - startedAt < 2_500, 'inactivity timeout must fire promptly');
});

test('safe-open: steady drip inside the idle window still verifies', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(9));
      c.stdout.write(Buffer.from('abc'));
      setTimeout(() => c.stdout.write(Buffer.from('def')), 80);
      setTimeout(() => c.stdout.write(Buffer.from('ghi')), 160);
    },
    onVerify: (c) => c.stderr.write('TELEVAULT-VERIFY ok\n'),
  });
  // Total transfer (~160ms) exceeds the 150ms idle window; only re-arming saves it.
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 150 }), SAFE_FILE);
  assert.equal((await collectStream(opened.stream)).toString('utf8'), 'abcdefghi');
});

test('safe-open: stderr flood without newline fails typed instead of growing forever', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
      c.stderr.write(Buffer.alloc(9000, 0x78));
    },
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 5_000 }), SAFE_FILE);
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
});

test('safe-open: destroying the body stream kills the helper child', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(10));
      c.stdout.write(Buffer.from('abc'));
    },
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 5_000 }), SAFE_FILE);
  opened.stream.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(child.killCalls >= 1, 'an abandoned body must not leave the helper running');
});

// --- DEFECT-SAFEOPEN-DOUBLE-FAIL-CRASH regression ---

test('safe-open: verify-fail seguido de exit não derruba o host e rejeita uma vez só', async () => {
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  let exitListener = null;
  const child = fakeChild({
    onRequest: (c) => {
      // Producer with wrong argv: typed verify failure on stderr, then exit.
      c.stderr.write('TELEVAULT-VERIFY fail:invalid-request\n');
      c.stdout.end();
      queueMicrotask(() => { if (exitListener) exitListener(2); });
    },
  });
  const clientOn = child.on.bind(child);
  child.on = (event, listener) => {
    if (event === 'exit') exitListener = listener;
    return clientOn(event, listener);
  };
  const safeOpen = createNativeSafeOpen({
    helperPath: 'fake-helper.exe',
    existsSync: () => true,
    spawnImpl: () => child,
  });
  await assert.rejects(
    () => safeOpen(SAFE_ROOT, path.join(SAFE_ROOT, 'a.txt')),
    (error) => error.code === 'headless-safe-open-capability-unavailable'
      && /verify-invalid-request/.test(error.message),
  );
  // Host alive: a second failure path after the rejection must be a no-op.
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test('safe-open: spawn real do helper aterrissado com argv errado rejeita tipado sem derrubar o host', async (t) => {
  if (process.platform !== 'win32') { t.skip('helper aterrissado é o binário Windows'); return; }
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { spawn } = require('node:child_process');
  const helperPath = path.resolve(__dirname, '../vendor/televault-safe-open/televault-safe-open-helper.exe');
  if (!fsModule.existsSync(helperPath)) { t.skip('binário do helper não aterrissado nesta árvore'); return; }
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(__dirname, 'tv-safeopen-real-'));
  try {
    const wrongArgvOpen = createNativeSafeOpen({
      helperPath,
      // Real spawn of the landed binary, but with wrong argv ([] instead of --stdio-v1).
      spawnImpl: (cmd) => spawn(cmd, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
    });
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    await assert.rejects(
      () => wrongArgvOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && /verify-invalid-request/.test(error.message),
    );

    // Host alive and the correct --stdio-v1 flow still verifies end to end.
    const safeOpen = createNativeSafeOpen({ helperPath });
    const opened = await safeOpen(dir, target);
    assert.equal(opened.size, Buffer.byteLength('synthetic-body'));
    assert.equal((await collectStream(opened.stream)).toString('utf8'), 'synthetic-body');
    assert.equal(await opened.verifyUnchanged(), true);
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});


// --- Failure-model probes (a)-(f): synthetic fake children only ---

function captureChildEvent(child, event) {
  let listener = null;
  const original = child.on.bind(child);
  child.on = (ev, fn) => {
    if (ev === event) listener = fn;
    return original(ev, fn);
  };
  return () => listener;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('safe-open probe (a): filho morre antes de qualquer byte do header rejeita tipado uma vez', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.end();
      queueMicrotask(() => getExit()(1));
    },
  });
  const getExit = captureChildEvent(child, 'exit');
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable' && /exit-1|exit-before-verify/.test(error.message),
  );
  assert.ok(child.killCalls >= 1);
});

test('safe-open probe (a2): evento error do filho antes do header rejeita tipado', async () => {
  const child = fakeChild({
    onRequest: () => queueMicrotask(() => getError()()),
  });
  const getError = captureChildEvent(child, 'error');
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable' && /helper-error/.test(error.message),
  );
});

test('safe-open probe (b): filho morre depois do header e antes do ok destrói o body uma vez', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(10));
      c.stdout.write(Buffer.from('abc'));
      setTimeout(() => {
        c.stdout.end();
        getExit()(1);
      }, 20);
    },
  });
  const getExit = captureChildEvent(child, 'exit');
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE);
  let errorEvents = 0;
  opened.stream.on('error', () => { errorEvents++; });
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
  await sleepMs(30);
  assert.equal(errorEvents, 1);
});

test('safe-open probe (c): destroy pós-header antes do attach não crasha e o pipeline percebe pelo close', async () => {
  const { pipeline, Writable } = require('node:stream');
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
      setTimeout(() => c.stderr.write('TELEVAULT-VERIFY fail:verify-mismatch\n'), 10);
    },
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE);
  await sleepMs(80); // fail() destroys the body while no consumer is attached; recorder holds it.
  const sink = new Writable({ write(_chunk, _enc, cb) { cb(); } });
  const outcome = await Promise.race([
    new Promise((resolve) => pipeline(opened.stream, sink, (error) => resolve(error ? `error:${error.code || error.message}` : 'done'))),
    sleepMs(800).then(() => 'hung'),
  ]);
  assert.notEqual(outcome, 'hung', 'pipeline must settle after pre-attach destroy');
  assert.match(outcome, /error|ERR_STREAM_PREMATURE_CLOSE/);
});

test('safe-open probe (c2): exitcode depois do ok é ignorado e o corpo já verificado entrega', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
    },
    onVerify: (c) => {
      c.stderr.write('TELEVAULT-VERIFY ok\n');
      setTimeout(() => getExit()(1), 20);
    },
  });
  const getExit = captureChildEvent(child, 'exit');
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE);
  assert.equal((await collectStream(opened.stream)).toString('utf8'), 'abc');
  await sleepMs(40);
});

test('safe-open probe (d1): stdout com lixo não-JSON rejeita bad-header tipado', async () => {
  const child = fakeChild({
    onRequest: (c) => c.stdout.write(Buffer.from('lixo-sem-json\n')),
  });
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable' && /bad-header/.test(error.message),
  );
});

test('safe-open probe (d2): token fail: gigante com caminho e segredo nunca vaza na razão', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stderr.write('TELEVAULT-VERIFY fail:C:\\Users\\segredo\\TOKEN-1234567890\n');
    },
  });
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => {
      assert.equal(error.message.includes('segredo'), false, error.message);
      assert.equal(error.message.includes('TOKEN'), false, error.message);
      assert.equal(error.message.includes('CUsers'), false, error.message);
      return error.code === 'headless-safe-open-capability-unavailable';
    },
  );
});

test('safe-open probe (d3): header gigante sem newline rejeita header-too-large', async () => {
  const child = fakeChild({
    onRequest: (c) => c.stdout.write(Buffer.alloc(5000, 0x78)),
  });
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => /header-too-large/.test(error.message),
  );
});

test('safe-open probe (e): filho que nunca sai é morto pelo close após o corpo drenar verificado', async () => {
  const child = fakeChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
    },
    onVerify: (c) => c.stderr.write('TELEVAULT-VERIFY ok\n'),
    // never emits exit
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE);
  assert.equal((await collectStream(opened.stream)).toString('utf8'), 'abc');
  await sleepMs(50);
  assert.ok(child.killCalls >= 1, 'close must kill a child that never exits');
});

test('safe-open probe (f): erro no stdin do filho não derruba o host e rejeita tipado', async () => {
  let thrown = null;
  const child = fakeChild({
    onRequest: (c) => {
      setTimeout(() => {
        try { c.stdin.emit('error', new Error('EPIPE synthetic')); } catch (error) { thrown = error; }
      }, 20);
    },
  });
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable',
  );
  assert.equal(thrown, null, 'unhandled stdin error event must not be thrown');
});

test('safe-open probe (f2): erro no stderr do filho não derruba o host e rejeita tipado', async () => {
  let thrown = null;
  const child = fakeChild({
    onRequest: (c) => {
      setTimeout(() => {
        try { c.stderr.emit('error', new Error('stderr synthetic')); } catch (error) { thrown = error; }
      }, 20);
    },
  });
  await assert.rejects(
    openSafeFileViaHelper(configFor(child, { timeoutMs: 1_000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable',
  );
  assert.equal(thrown, null, 'unhandled stderr error event must not be thrown');
});


test('safe-open: allowlist do cliente espelha os FailCode do produtor (anti-drift)', (t) => {
  const fsModule = require('node:fs');
  const guardPath = path.resolve(__dirname, '../vendor/televault-safe-open/src/path_guard.rs');
  const clientPath = path.resolve(__dirname, '../src/cfapi/safe-open-helper-client.ts');
  if (!fsModule.existsSync(guardPath)) { t.skip('produtor não aterrissado nesta árvore'); return; }
  const guardSource = fsModule.readFileSync(guardPath, 'utf8');
  const producerCodes = [...guardSource.matchAll(/FailCode::\w+ => "([^"]+)"/g)].map((match) => match[1]).sort();
  assert.ok(producerCodes.length >= 8, 'extração dos FailCode do produtor falhou');
  const clientSource = fsModule.readFileSync(clientPath, 'utf8');
  const setBlock = clientSource.match(/KNOWN_VERIFY_REASONS = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(setBlock, 'KNOWN_VERIFY_REASONS não encontrado no cliente');
  const clientCodes = [...setBlock[1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
  assert.deepEqual(clientCodes, producerCodes);
});

// --- Failure-model matrix (reverification against the current client) ---

function matrixChild(behavior) {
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
  stdin.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('"relPath"')) behavior.onRequest?.(child);
    if (text.includes('VERIFY')) behavior.onVerify?.(child);
  });
  return child;
}

test('matriz S1: filho morre antes do header rejeita tipado uma vez, sem crash', async () => {
  const child = matrixChild({
    onRequest: (c) => { queueMicrotask(() => c.emitExit(1)); },
  });
  await assert.rejects(
    () => openSafeFileViaHelper(configFor(child, { timeoutMs: 5000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable' && /exit-1/.test(error.message),
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
});

test('matriz S2: filho morre pós-header pré-ok derruba o stream e verifyUnchanged=false', async () => {
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const child = matrixChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(10));
      c.stdout.write(Buffer.from('abc'));
      queueMicrotask(() => c.emitExit(3));
    },
  });
  const safeOpen = createNativeSafeOpen({
    helperPath: 'fake-helper.exe', existsSync: () => true, spawnImpl: () => child, timeoutMs: 5000,
  });
  const opened = await safeOpen(SAFE_ROOT, SAFE_FILE);
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
  assert.equal(await opened.verifyUnchanged(), false);
});

test('matriz S3: filho morre pós-ok não gera erro após EOF verificado', async () => {
  const child = matrixChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
    },
    onVerify: (c) => {
      c.stderr.write('TELEVAULT-VERIFY ok\n');
      queueMicrotask(() => c.emitExit(0));
    },
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 5000 }), SAFE_FILE);
  assert.equal((await collectStream(opened.stream)).toString('utf8'), 'abc');
  await new Promise((resolve) => setTimeout(resolve, 30));
});

test('matriz S4: destruir pós-header pré-attach não derruba o host e mata o filho', async () => {
  const child = matrixChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(10));
      c.stdout.write(Buffer.from('abc'));
    },
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 5000 }), SAFE_FILE);
  // No consumer listener attached yet: only the client's recorder exists.
  opened.stream.destroy(new Error('consumer gone'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(child.killCalls >= 1, 'close deve matar o filho');
});

test('matriz S5a: lixo não-JSON no header rejeita bad-header tipado', async () => {
  const child = matrixChild({
    onRequest: (c) => { c.stdout.write(Buffer.from('not-json-at-all\n')); },
  });
  await assert.rejects(
    () => openSafeFileViaHelper(configFor(child, { timeoutMs: 5000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable'
      && error.message === 'safe-open helper unavailable: bad-header',
  );
});

test('matriz S5b: token verify com caminho/segredo sai sanitizado pela allowlist', async () => {
  const child = matrixChild({
    onRequest: (c) => {
      c.stderr.write('TELEVAULT-VERIFY fail:/home/qs/secret-token-xyz\n');
      queueMicrotask(() => c.emitExit(2));
    },
  });
  await assert.rejects(
    () => openSafeFileViaHelper(configFor(child, { timeoutMs: 5000 }), SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable'
      && !error.message.includes('secret')
      && !error.message.includes('/home')
      && !error.message.includes('xyz')
      && /verify-mismatch/.test(error.message),
  );
});

test('matriz S6: filho que nunca sai é morto no close em fim normal e em destroy', async () => {
  const okChild = matrixChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
    },
    onVerify: (c) => c.stderr.write('TELEVAULT-VERIFY ok\n'),
    // Never emits exit.
  });
  const openedOk = await openSafeFileViaHelper(configFor(okChild, { timeoutMs: 5000 }), SAFE_FILE);
  assert.equal((await collectStream(openedOk.stream)).toString('utf8'), 'abc');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(okChild.killCalls >= 1, 'fim normal verificado também fecha matando');

  const hangingChild = matrixChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(10));
      c.stdout.write(Buffer.from('abc'));
    },
    // Never verifies and never exits; consumer abandons the body.
  });
  const openedHanging = await openSafeFileViaHelper(configFor(hangingChild, { timeoutMs: 5000 }), SAFE_FILE);
  openedHanging.stream.destroy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(hangingChild.killCalls >= 1, 'destroy no meio do corpo mata o filho pendurado');
});

test('matriz S7: pipe quebrado no envio do VERIFY vira falha tipada do stream, sem crash', async () => {
  const child = matrixChild({
    onRequest: (c) => {
      c.stdout.write(headerLine(3));
      c.stdout.write(Buffer.from('abc'));
    },
    onVerify: (c) => {
      const pipeError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      c.stdin.destroy(pipeError);
    },
  });
  const opened = await openSafeFileViaHelper(configFor(child, { timeoutMs: 5000 }), SAFE_FILE);
  await assert.rejects(collectStream(opened.stream), (error) => error.code === 'EVERIFYFAILED');
  await new Promise((resolve) => setTimeout(resolve, 30));
});

// --- stdio-unavailable reachability lock (real resolution path) ---
// The branch only fires for injected spawns returning null stdio. Through the
// real resolver + default spawn it is unreachable by construction: the env
// override must be an existing regular file, the fallback candidate may be
// missing (helper-missing gate fires first), and real spawns always pipe stdio.

test('stdio lock (a): override bogus cai no fallback e o cliente rejeita helper-missing sem vazar caminho', async () => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(osModule.tmpdir(), 'tv-stdio-lock-'));
  try {
    const bogus = path.join(dir, 'does-not-exist-helper.exe');
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: bogus }, dir, undefined, 'win32');
    assert.ok(!resolved.includes('does-not-exist'), 'override inexistente nunca é honrado');
    assert.ok(resolved.endsWith(path.join('televault-cfapi', 'bin', 'televault-safe-open-helper.exe')),
      `fallback deve ser o último candidato vendor, veio ${resolved}`);
    const safeOpen = createNativeSafeOpen({ helperPath: bogus });
    await assert.rejects(
      () => safeOpen(dir, path.join(dir, 'part.bin')),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && error.message === 'safe-open helper unavailable: helper-missing'
        && !error.message.includes(dir)
        && !error.message.includes('does-not-exist'),
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('stdio lock (b): arquivo existente não-executável via override rejeita helper-error, nunca stdio-unavailable', async () => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(osModule.tmpdir(), 'tv-stdio-lock-'));
  try {
    const notABinary = path.join(dir, 'not-a-binary.txt');
    fsModule.writeFileSync(notABinary, 'plain text, definitely not an executable\n');
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: notABinary }, dir, undefined, 'win32');
    assert.equal(resolved, notABinary, 'arquivo regular existente pelo override é honrado');
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    const safeOpen = createNativeSafeOpen({ helperPath: resolved });
    await assert.rejects(
      () => safeOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && !/stdio-unavailable/.test(error.message)
        && !error.message.includes(dir),
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('stdio lock (c): ramo stdio-unavailable só dispara para spawn injetado com stdio nulo', async () => {
  const child = {
    stdin: null, stdout: null, stderr: null,
    killCalls: 0,
    kill() { this.killCalls++; return true; },
    on() { return this; },
  };
  await assert.rejects(
    () => openSafeFileViaHelper({
      helperPath: 'fake-helper.exe',
      canonicalRoot: SAFE_ROOT,
      existsSync: () => true,
      spawnImpl: () => child,
    }, SAFE_FILE),
    (error) => error.code === 'headless-safe-open-capability-unavailable'
      && error.message === 'safe-open helper unavailable: stdio-unavailable',
  );
  assert.equal(child.killCalls, 1, 'o ramo stdio-unavailable mata o filho injetado antes de rejeitar');
});

test('stdio lock (d): override para diretório existente cai no fallback sem vazar caminho', async () => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(osModule.tmpdir(), 'tv-stdio-lock-'));
  try {
    const helperDir = path.join(dir, 'helper-dir');
    fsModule.mkdirSync(helperDir);
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: helperDir }, dir, undefined, 'win32');
    assert.notEqual(resolved, helperDir, 'diretório nunca é honrado como helper');
    assert.ok(resolved.endsWith(path.join('televault-cfapi', 'bin', 'televault-safe-open-helper.exe')),
      `fallback deve ser o último candidato vendor, veio ${resolved}`);
    const safeOpen = createNativeSafeOpen({ helperPath: resolved });
    await assert.rejects(
      () => safeOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && error.message === 'safe-open helper unavailable: helper-missing'
        && !error.message.includes(dir)
        && !error.message.includes('helper-dir'),
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('stdio lock (e): override para arquivo vazio (0 bytes) rejeita tipado (helper-error/spawn-failed) sem caminho', async () => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(osModule.tmpdir(), 'tv-stdio-lock-'));
  try {
    const emptyHelper = path.join(dir, 'empty-helper.exe');
    fsModule.writeFileSync(emptyHelper, '');
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: emptyHelper }, dir, undefined, 'win32');
    assert.equal(resolved, emptyHelper, 'arquivo regular existente, mesmo vazio, é honrado pelo resolver');
    const safeOpen = createNativeSafeOpen({ helperPath: resolved });
    await assert.rejects(
      () => safeOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && /safe-open helper unavailable: (helper-error|spawn-failed)/.test(error.message)
        && !/stdio-unavailable/.test(error.message)
        && !error.message.includes(dir),
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('toctou lock (f): apagar o helper entre o gate existsSync e o spawn rejeita tipado sem filho vivo', async () => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { spawn } = require('node:child_process');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const landedHelper = path.resolve(__dirname, '../vendor/televault-safe-open/televault-safe-open-helper.exe');
  const dir = fsModule.mkdtempSync(path.join(__dirname, 'tv-stdio-toctou-'));
  try {
    const helperCopy = path.join(dir, 'televault-safe-open-helper.exe');
    fsModule.copyFileSync(landedHelper, helperCopy);
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');

    // Control: the copy is a runnable helper before any deletion.
    const controlOpen = createNativeSafeOpen({ helperPath: helperCopy });
    const controlOpened = await controlOpen(dir, target);
    assert.equal((await collectStream(controlOpened.stream)).toString('utf8'), 'synthetic-body');
    assert.equal(await controlOpened.verifyUnchanged(), true);
    assert.ok(fsModule.existsSync(helperCopy), 'a cópia segue presente para o gate da segunda chamada');
    // Fresh copy for the TOCTOU leg: never executed, so no image lock can block the delete.
    const toctouCopy = path.join(dir, 'televault-safe-open-helper-toctou.exe');
    fsModule.copyFileSync(landedHelper, toctouCopy);

    // TOCTOU: existsSync passes (grammar of the client gate), then the wrapper
    // deletes the binary before spawning for real.
    let spawnedChild = null;
    const deletingOpen = createNativeSafeOpen({
      helperPath: toctouCopy,
      spawnImpl: (cmd, args) => {
        fsModule.rmSync(cmd, { force: true, maxRetries: 10, retryDelay: 50 });
        spawnedChild = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        return spawnedChild;
      },
    });
    await assert.rejects(
      () => deletingOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && /safe-open helper unavailable: (helper-error|spawn-failed)/.test(error.message)
        && !/stdio-unavailable/.test(error.message)
        && !error.message.includes(dir),
    );
    assert.equal(fsModule.existsSync(toctouCopy), false, 'a cópia foi apagada entre gate e spawn');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(spawnedChild, 'o wrapper spawnou de verdade');
    assert.ok(
      spawnedChild.pid === undefined || spawnedChild.killed === true || spawnedChild.exitCode !== null,
      'nenhum filho vivo vaza no caminho TOCTOU',
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('symlink lock (g): override por symlink para binário válido é honrado e spawna de verdade', async (t) => {
  if (process.platform !== 'win32') { t.skip('binário aterrissado é o Windows'); return; }
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const landedHelper = path.resolve(__dirname, '../vendor/televault-safe-open/televault-safe-open-helper.exe');
  if (!fsModule.existsSync(landedHelper)) { t.skip('binário do helper não aterrissado nesta árvore'); return; }
  const dir = fsModule.mkdtempSync(path.join(__dirname, 'tv-stdio-symlink-'));
  try {
    const realBinary = path.join(dir, 'real-helper.exe');
    fsModule.copyFileSync(landedHelper, realBinary);
    const linkPath = path.join(dir, 'linked-helper.exe');
    try {
      fsModule.symlinkSync(realBinary, linkPath, 'file');
    } catch {
      t.skip('symlink de arquivo indisponível neste ambiente');
      return;
    }
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: linkPath }, dir, undefined, 'win32');
    assert.equal(resolved, linkPath, 'symlink para arquivo regular é honrado pelo resolver');
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    const safeOpen = createNativeSafeOpen({ helperPath: resolved });
    const opened = await safeOpen(dir, target);
    assert.equal((await collectStream(opened.stream)).toString('utf8'), 'synthetic-body');
    assert.equal(await opened.verifyUnchanged(), true);
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('symlink lock (h): override por symlink para diretório cai no fallback helper-missing sem caminho cru', async (t) => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(__dirname, 'tv-stdio-symlink-'));
  try {
    const realDir = path.join(dir, 'real-dir');
    fsModule.mkdirSync(realDir);
    const linkPath = path.join(dir, 'linked-dir');
    try {
      fsModule.symlinkSync(realDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('symlink de diretório indisponível neste ambiente');
      return;
    }
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: linkPath }, dir, undefined, 'win32');
    assert.notEqual(resolved, linkPath, 'symlink para diretório nunca é honrado como helper');
    assert.ok(resolved.endsWith(path.join('televault-cfapi', 'bin', 'televault-safe-open-helper.exe')),
      `fallback deve ser o último candidato vendor, veio ${resolved}`);
    const safeOpen = createNativeSafeOpen({ helperPath: resolved });
    await assert.rejects(
      () => safeOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && error.message === 'safe-open helper unavailable: helper-missing'
        && !error.message.includes(dir)
        && !error.message.includes('linked-dir'),
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});

test('symlink lock (i): symlink quebrado resolve helper-missing limpo', async (t) => {
  const fsModule = require('node:fs');
  const osModule = require('node:os');
  const { resolveSafeOpenHelperPath } = require('../scripts/televault-cli');
  const { createNativeSafeOpen } = require('../src/cfapi/sync-headless-runtime');
  const dir = fsModule.mkdtempSync(path.join(__dirname, 'tv-stdio-symlink-'));
  try {
    const linkPath = path.join(dir, 'broken-helper.exe');
    try {
      fsModule.symlinkSync(path.join(dir, 'missing-target.exe'), linkPath, 'file');
    } catch {
      t.skip('symlink indisponível neste ambiente');
      return;
    }
    const target = path.join(dir, 'part.bin');
    fsModule.writeFileSync(target, 'synthetic-body');
    const resolved = resolveSafeOpenHelperPath({ TELEVAULT_SAFE_OPEN_HELPER: linkPath }, dir, undefined, 'win32');
    assert.notEqual(resolved, linkPath, 'symlink quebrado nunca é honrado pelo resolver');
    const safeOpen = createNativeSafeOpen({ helperPath: resolved });
    await assert.rejects(
      () => safeOpen(dir, target),
      (error) => error.code === 'headless-safe-open-capability-unavailable'
        && error.message === 'safe-open helper unavailable: helper-missing'
        && !error.message.includes(dir)
        && !error.message.includes('broken-helper'),
    );
  } finally {
    fsModule.rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});
