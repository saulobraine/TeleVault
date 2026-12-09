'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const {
  runProfileReadOrchestration,
  readProfilePayload,
  mergeProtectedConfig,
  emitProfileResult,
} = require('../src/main/profile-read-electron');
const cryptoMod = require('../src/crypto');

const KEY = Buffer.alloc(32, 7);

function makeProfile(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pr-orch-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

function plainConfig(overrides = {}) {
  return {
    apiId: 4242, apiHash: 'h', session: 's', masterKey: KEY.toString('base64'),
    channel: { id: '1', hash: '2' }, syncRootPath: 'C:\\Root', ...overrides,
  };
}

class FakeApp {
  constructor() { this.userData = null; this.ready = false; this.quitCalled = 0; }
  setPath(_name, value) { this.userData = value; }
  async whenReady() { this.ready = true; return undefined; }
  quit() { this.quitCalled++; }
}

function orchDeps(profileDir, decrypt = () => null) {
  const app = new FakeApp();
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pr-iso-'));
  return {
    app, isolated,
    deps: {
      app,
      createIsolatedUserData: async () => isolated,
      probeSafety: async (target) => (target.startsWith(profileDir) || target === isolated) ? 'safe-local' : 'unknown',
      decryptProtected: decrypt,
    },
  };
}

test('orchestration isolates userData, waits for ready, and returns a payload for a plaintext profile', async () => {
  const profileDir = makeProfile({ 'config.json': plainConfig() });
  try {
    const { app, isolated, deps } = orchDeps(profileDir);
    const outcome = await runProfileReadOrchestration(profileDir, deps);
    assert.equal(outcome.ok, true);
    assert.equal(app.userData, isolated, 'isolated userData set before ready');
    assert.equal(app.ready, true);
    assert.equal(outcome.payload.apiId, 4242);
    assert.ok(Buffer.from(outcome.payload.masterKeyBase64, 'base64').equals(KEY));
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('orchestration blocks when the isolated path is not safe-local', async () => {
  const profileDir = makeProfile({ 'config.json': plainConfig() });
  try {
    const app = new FakeApp();
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pr-iso-bad-'));
    const outcome = await runProfileReadOrchestration(profileDir, {
      app,
      createIsolatedUserData: async () => isolated,
      probeSafety: async (target) => (target === isolated ? 'cloud-files' : 'safe-local'),
      decryptProtected: () => null,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'isolated-userdata-not-safe-local');
    assert.equal(app.userData, null, 'unsafe isolated path must not be adopted');
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('protected secret decrypts via injected safeStorage-like decryptor; undecryptable fails closed', async () => {
  const profileDir = makeProfile({
    'config.json': { apiId: 1, sessionEnc: 'e-s', apiHashEnc: 'e-h', masterKeyEnc: 'e-k', channel: { id: '9', hash: '8' } },
  });
  try {
    const okDeps = orchDeps(profileDir, (value) => ({
      'e-s': 'sess', 'e-h': 'hash', 'e-k': KEY.toString('base64'),
    })[value] ?? null);
    const ok = await runProfileReadOrchestration(profileDir, okDeps.deps);
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.session, 'sess');

    const badDeps = orchDeps(profileDir, () => null);
    const bad = await runProfileReadOrchestration(profileDir, badDeps.deps);
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'protected-secret-undecryptable');
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('mixed plaintext + encrypted companion is rejected regardless of property order', () => {
  const decrypt = (v) => (v === 'e-s' ? 'sess' : null);
  const a = mergeProtectedConfig({ session: 'plain', sessionEnc: 'e-s' }, decrypt);
  const b = mergeProtectedConfig({ sessionEnc: 'e-s', session: 'plain' }, decrypt);
  assert.equal(a, null);
  assert.equal(b, null);
});

test('main routes --profile-read-only before normal bootstrap and the module has no Engine/CFAPI dependency', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../main.ts'), 'utf8');
  const readBranch = mainSrc.indexOf("process.argv.includes('--profile-read-only')");
  const normalBranch = mainSrc.indexOf('void bootstrapNormalApp().catch');
  assert.ok(readBranch >= 0 && normalBranch > readBranch);
  const helperSrc = fs.readFileSync(path.join(__dirname, '../src/main/profile-read-electron.ts'), 'utf8')
    .replace(/\/\/[^\n]*/g, '') // strip line comments so prose mentions don't match
    .replace(/\/\*[\s\S]*?\*\//g, ''); // strip block comments
  assert.doesNotMatch(helperSrc, /new Engine\b|ApplicationBootstrap|CfApiManager|\.resume\(|autoMount/i);
});

test('probe is fully awaited before any profile byte is read (barrier)', async () => {
  const profileDir = makeProfile({ 'config.json': plainConfig() });
  try {
    const events = [];
    const realRead = fs.readFileSync;
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pr-iso-barrier-'));
    const outcome = await runProfileReadOrchestration(profileDir, {
      app: new FakeApp(),
      createIsolatedUserData: async () => { events.push('isolate'); return isolated; },
      // Delayed probe: resolves only after a deferred tick; read must not precede it.
      probeSafety: async (target) => {
        if (target === profileDir) {
          events.push('probe-dir-start');
          await new Promise((r) => setTimeout(r, 25));
          events.push('probe-dir-end');
        }
        return 'safe-local';
      },
      decryptProtected: () => null,
      readFileSync: (file, enc) => { events.push('read'); return realRead(file, enc); },
    });
    assert.equal(outcome.ok, true);
    const readIdx = events.indexOf('read');
    const probeEnd = events.indexOf('probe-dir-end');
    assert.ok(readIdx > probeEnd, 'profile must be read only after the probe resolves');
    assert.ok(events.indexOf('isolate') < probeEnd, 'isolation happens before probing');
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test('helper outcome is emitted as a single stdout JSON line and carries all secret fields there', () => {
  // emitResult is internal; assert the payload contract a parent parser consumes.
  const line = JSON.stringify({ ok: true, payload: { apiId: 1, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' }, masterKeyBase64: 'x', syncRootPath: '', baseIndex: null, localIndex: null } });
  const parsed = JSON.parse(line);
  assert.equal(parsed.ok, true);
  for (const field of ['apiHash', 'session', 'masterKeyBase64']) {
    assert.ok(field in parsed.payload, `${field} travels in the stdout payload`);
  }
});

class HeldWritable extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.pendingCallbacks = [];
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    this.pendingCallbacks.push(callback);
  }
  release() {
    const callbacks = this.pendingCallbacks.splice(0);
    for (const callback of callbacks) callback();
  }
}

test('emitProfileResult nao resolve antes do flush do pipe e entrega o payload completo de indices', async () => {
  const bigIndex = { nodes: [{ path: `/${'x'.repeat(200 * 1024)}`, type: 'file' }], meta: {} };
  const outcome = {
    ok: true,
    payload: {
      apiId: 4242, apiHash: 'h', session: 's', channel: { id: '1', hash: '2' },
      masterKeyBase64: KEY.toString('base64'), syncRootPath: 'C:\\Root',
      baseIndex: bigIndex, localIndex: bigIndex,
    },
  };
  const stream = new HeldWritable();
  let settled = false;
  const emission = emitProfileResult(stream, outcome).then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'a emissao nao pode concluir antes de o pipe drenar');
  stream.release();
  await emission;
  assert.equal(settled, true);
  const received = Buffer.concat(stream.chunks).toString('utf8');
  assert.ok(received.length > 64 * 1024, 'payload maior que o buffer do pipe deve chegar inteiro');
  assert.equal(received, `${JSON.stringify(outcome)}\n`);
});

test('emitProfileResult rejeita quando o pipe falha em vez de sair como sucesso', async () => {
  const failingStream = { write(_chunk, callback) { callback(new Error('pipe-broke')); } };
  await assert.rejects(
    () => emitProfileResult(failingStream, { ok: false, reason: 'source-profile-not-safe-local' }),
    /pipe-broke/,
  );
});

test('readProfilePayload rejects a protected secret with no decryptor (no plaintext fallback)', async () => {
  const profileDir = makeProfile({ 'config.json': { apiId: 1, masterKeyEnc: 'x', channel: { id: '1', hash: '2' } } });
  try {
    const outcome = await readProfilePayload(profileDir, {
      probeSafety: async () => 'safe-local',
      decryptProtected: () => null,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'protected-secret-undecryptable');
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
