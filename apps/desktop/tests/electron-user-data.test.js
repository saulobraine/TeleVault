'use strict';

const { test, beforeEach, afterEach } = require('node:test');

// Rastreio de termino (molde 91abae3 cli-upload-core, P2 homologacao TerminoLogs):
// se o runner morrer no meio do arquivo (assinatura de termino sem stack),
// o stderr nomeia o ultimo teste executado/iniciado. So escreve — exit code
// e handles intocados, zero assert/semantica alterados.
let ultimoTeste = '(nenhum)';
beforeEach((t) => { ultimoTeste = t.name; });
afterEach((t) => {
  ultimoTeste = t.name;
  process.stderr.write(`[electron-user-data] ultimo teste: ${t.name}\n`);
});
process.on('exit', () => {
  process.stderr.write(`[electron-user-data] saida do processo; ultimo teste: ${ultimoTeste}\n`);
});
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {
  configureElectronUserData,
  configureElectronUserDataAsync,
  isCloudFilesReparseTag,
  probeProfileFileSafety,
  probeProfileFileSafetyAsync,
  probeCloudFilesAncestor,
  probeCloudFilesAncestorAsync,
} = require('../src/main/electron-user-data');

function fakeApp(userDataPath) {
  return {
    current: userDataPath,
    setCalls: [],
    getPath(name) {
      assert.equal(name, 'userData');
      return this.current;
    },
    setPath(name, value) {
      assert.equal(name, 'userData');
      this.setCalls.push(value);
      this.current = value;
    },
  };
}

test('Cloud Files userData is redirected before Electron creates its singleton lock', { skip: process.platform !== 'win32' }, () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const created = [];
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: (candidate) => candidate === 'C:/Users/admin/AppData/Roaming/televault',
    ensureDirectory: (candidate) => created.push(candidate),
  });

  assert.deepEqual(result, {
    originalPath: 'C:/Users/admin/AppData/Roaming/televault',
    activePath: path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile'),
    redirected: true,
  });
  const fallbackPath = path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile');
  assert.deepEqual(app.setCalls, [fallbackPath]);
  assert.deepEqual(created, [fallbackPath]);
});

test('Cloud Files fallback profile selects a second local profile instead of reusing tagged source', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const created = [];
  const cloudPaths = new Set([
    'C:/Users/admin/AppData/Roaming/televault',
    path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile'),
  ]);
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: (candidate) => cloudPaths.has(candidate),
    ensureDirectory: (candidate) => created.push(candidate),
  });
  const tempFallback = path.win32.join(require('node:os').tmpdir(), 'televault', 'profile');
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, tempFallback);
  assert.deepEqual(created, [tempFallback]);
});

test('unknown Cloud Files probe fails closed and redirects to a verified local fallback', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: (candidate) => candidate === 'C:/Users/admin/AppData/Roaming/televault' ? null : false,
    ensureDirectory: () => {},
  });
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, path.win32.join('C:/Users/admin/AppData/Local', 'televault', 'profile'));
});

test('unknown probes for all fallback candidates fail startup rather than reuse possibly tagged source', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  assert.throws(() => configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: () => null,
    ensureDirectory: () => assert.fail('must not create an unverified profile'),
  }), /Nenhum perfil local comprovadamente seguro/);
  assert.deepEqual(app.setCalls, []);
});

test('ordinary Electron userData is left unchanged', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/admin/AppData/Local',
    isCloudFilesPath: () => false,
    ensureDirectory: () => assert.fail('should not create a fallback profile'),
  });

  assert.deepEqual(result, {
    originalPath: 'C:/Users/admin/AppData/Roaming/televault',
    activePath: 'C:/Users/admin/AppData/Roaming/televault',
    redirected: false,
  });
  assert.deepEqual(app.setCalls, []);
});

test('fsutil profile probe is tri-state and errors/status ambiguity fail closed', () => {
  const cloud = probeProfileFileSafety('C:\\old\\config.json', 100, () => ({
    status: 0, stdout: 'Reparse Tag Value : 0x9000101a', stderr: '',
  }));
  const ordinary = probeProfileFileSafety('C:\\local\\config.json', 100, () => ({
    status: 1, stdout: '', stderr: 'Error 4390 (0x1126): The file or directory is not a reparse point.',
  }));
  const ambiguous = probeProfileFileSafety('C:\\unknown\\config.json', 100, () => ({
    status: 5, stdout: '', stderr: 'Access denied',
  }));
  const timedOut = probeProfileFileSafety('C:\\slow\\config.json', 100, () => ({
    status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
  }));
  assert.equal(cloud, process.platform === 'win32' ? 'cloud-files' : 'safe-local');
  assert.equal(ordinary, process.platform === 'win32' ? 'safe-local' : 'safe-local');
  assert.equal(ambiguous, process.platform === 'win32' ? 'unknown' : 'safe-local');
  assert.equal(timedOut, process.platform === 'win32' ? 'unknown' : 'safe-local');
});

// Termination hardening (QA5): sync rm under suite load can race a still
// settling async write in the temp tree (ENOTEMPTY/EBUSY on Windows) and
// fail the file hook instead of the test. Bounded named retry inside the
// (sync) hook; non-transient errors still throw.
function rmrfRetry(p) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return; }
    catch (err) {
      if (attempt === 2 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
      const until = Date.now() + 50 * (attempt + 1);
      while (Date.now() < until) { /* settle spin: hook stays synchronous */ }
    }
  }
}

test('absent fallback leaf inherits safety from existing local ancestors; CloudFiles/unknown ancestor fails closed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-profile-ancestor-'));
  t.after(() => rmrfRetry(root));
  const absent = path.join(root, 'not-yet-created', 'profile');
  assert.equal(probeCloudFilesAncestor(absent, { probe: () => 'safe-local' }), 'safe-local');
  assert.equal(probeCloudFilesAncestor(absent, {
    probe: (candidate) => candidate === root ? 'cloud-files' : 'safe-local',
  }), 'cloud-files');
  assert.equal(probeCloudFilesAncestor(absent, {
    probe: (candidate) => candidate === root ? 'unknown' : 'safe-local',
  }), 'unknown');
});

test('Windows Cloud Files tags are recognized without matching unrelated reparse tags', () => {
  assert.equal(isCloudFilesReparseTag(0x9000101a), true);
  assert.equal(isCloudFilesReparseTag(0x9000001a), true);
  assert.equal(isCloudFilesReparseTag(0xa000000c), false);
});

test('missing LOCALAPPDATA leaves a verified ordinary profile unchanged', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: '',
    isCloudFilesPath: () => false,
    ensureDirectory: () => assert.fail('ordinary profile should not need a fallback'),
  });

  assert.equal(result.redirected, false);
  assert.equal(result.activePath, 'C:/Users/admin/AppData/Roaming/televault');
  assert.deepEqual(app.setCalls, []);
});

test('missing LOCALAPPDATA still redirects a Cloud Files profile to verified temp fallback', () => {
  const app = fakeApp('C:/Users/admin/AppData/Roaming/televault');
  const created = [];
  const result = configureElectronUserData({
    app,
    platform: 'win32',
    localAppData: '',
    isCloudFilesPath: (candidate) => candidate === 'C:/Users/admin/AppData/Roaming/televault',
    ensureDirectory: (candidate) => created.push(candidate),
  });
  const tempFallback = path.win32.join(require('node:os').tmpdir(), 'televault', 'profile');
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, tempFallback);
  assert.deepEqual(created, [tempFallback]);
});

test('non-Windows platforms do not inspect or redirect userData', () => {
  const app = fakeApp('/home/test/.config/televault');
  const result = configureElectronUserData({
    app,
    platform: 'linux',
    localAppData: undefined,
    isCloudFilesPath: () => assert.fail('Cloud Files is Windows-specific'),
    ensureDirectory: () => assert.fail('should not create a fallback profile'),
  });

  assert.equal(result.redirected, false);
  assert.equal(result.activePath, '/home/test/.config/televault');
  assert.deepEqual(app.setCalls, []);
});

test('proven safe source and canonical dados path win over an already-populated fallback profile', async () => {
  const original = 'C:/Users/test/AppData/Roaming/televault';
  const sourceData = path.win32.join(original, 'dados');
  const fallback = path.win32.join('C:/Users/test/AppData/Local', 'televault', 'profile');
  const app = fakeApp(original);
  const probes = [];
  const result = await configureElectronUserDataAsync({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/test/AppData/Local',
    additionalSourcePaths: [sourceData],
    isCloudFilesPathAsync: async (candidate) => {
      probes.push(candidate);
      return candidate === original || candidate === sourceData ? false : true;
    },
    ensureDirectoryAsync: async () => assert.fail('safe source must be kept; do not select or touch the occupied fallback'),
  });
  assert.deepEqual(result, {
    originalPath: original,
    activePath: original,
    redirected: false,
    sourceSafety: 'safe-local',
    additionalSourceSafety: ['safe-local'],
  });
  assert.deepEqual(probes, [original, sourceData], 'fallback must not be considered after source paths are proven local');
  assert.deepEqual(app.setCalls, []);
  assert.notEqual(fallback, original, 'fixture models a distinct existing fallback containing different allowlisted files');
});

test('async userData configuration redirects cloud or unknown sources only to a verified fallback', async () => {
  for (const sourceSafety of ['cloud-files', 'unknown']) {
    const original = 'C:/Users/test/AppData/Roaming/televault';
    const sourceData = path.win32.join(original, 'dados');
    const fallback = path.win32.join('C:/Users/test/AppData/Local', 'televault', 'profile');
    const app = fakeApp(original);
    const prepared = [];
    const result = await configureElectronUserDataAsync({
      app,
      platform: 'win32',
      localAppData: 'C:/Users/test/AppData/Local',
      additionalSourcePaths: [sourceData],
      isCloudFilesPathAsync: async (candidate) => {
        if (candidate === original || candidate === sourceData) {
          return sourceSafety === 'cloud-files' ? true : sourceSafety === 'safe-local' ? false : null;
        }
        return candidate === fallback ? false : null;
      },
      ensureDirectoryAsync: async (candidate) => { prepared.push(candidate); },
    });
    assert.deepEqual(result, {
      originalPath: original,
      activePath: fallback,
      redirected: true,
      sourceSafety,
      additionalSourceSafety: [sourceSafety],
    });
    assert.deepEqual(app.setCalls, [fallback]);
    assert.deepEqual(prepared, [fallback]);
  }
});

test('packaged normal entrypoint probes userData and canonical data path asynchronously before the lock', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const configureAt = mainSource.indexOf('await configureElectronUserDataAsync');
  const lockAt = mainSource.indexOf('app.requestSingleInstanceLock');
  assert.ok(configureAt >= 0 && lockAt > configureAt, 'async safe-profile selection must precede the single-instance lock');
  assert.match(mainSource, /additionalSourcePaths:\s*\[resolveDataDir\(originalUserDataPath\)\]/);
});

test('async userData configuration redirects only after async fail-closed probes and directory preparation', async () => {
  const original = 'C:/Users/test/AppData/Roaming/televault';
  const app = fakeApp(original);
  const calls = [];
  const result = await configureElectronUserDataAsync({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/test/AppData/Local',
    additionalSourcePaths: [path.win32.join(original, 'dados')],
    isCloudFilesPathAsync: async (candidate) => {
      calls.push(candidate);
      await Promise.resolve();
      return candidate === original;
    },
    ensureDirectoryAsync: async (candidate) => { calls.push(`mkdir:${candidate}`); },
  });
  const fallback = path.win32.join('C:/Users/test/AppData/Local', 'televault', 'profile');
  assert.deepEqual(result, {
    originalPath: original,
    activePath: fallback,
    redirected: true,
    sourceSafety: 'cloud-files',
    additionalSourceSafety: ['safe-local'],
  });
  assert.equal(calls.includes(`mkdir:${fallback}`), true);
  assert.deepEqual(app.setCalls, [fallback]);
});

test('async userData setup refuses all unknown candidates and leaves original path untouched', async () => {
  const app = fakeApp('C:/Users/test/AppData/Roaming/televault');
  await assert.rejects(() => configureElectronUserDataAsync({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/test/AppData/Local',
    isCloudFilesPathAsync: async () => null,
    ensureDirectoryAsync: async () => assert.fail('must not create an unverified fallback'),
  }), /Nenhum perfil local comprovadamente seguro/);
  assert.deepEqual(app.setCalls, []);
});

test('async fsutil profile probe keeps Cloud Files tags and ambiguous results tri-state', async () => {
  const runner = (result) => async () => result;
  assert.equal(await probeProfileFileSafetyAsync('C:\\old\\config.json', 250, runner({
    status: 0, stdout: 'Reparse Tag Value : 0x9000101a',
  }), 'win32'), 'cloud-files');
  assert.equal(await probeProfileFileSafetyAsync('C:\\local\\config.json', 250, runner({
    status: 1, stderr: 'Error 4390 (0x1126): The file or directory is not a reparse point.',
  }), 'win32'), 'safe-local');
  assert.equal(await probeProfileFileSafetyAsync('C:\\unknown\\config.json', 250, runner({ status: 5, stderr: 'Access denied' }), 'win32'), 'unknown');
  assert.equal(await probeProfileFileSafetyAsync('C:\\slow\\config.json', 250, runner({ status: null, timedOut: true }), 'win32'), 'unknown');
});

test('async ancestor probe never follows symlinks and unknown ancestors fail closed', async () => {
  const root = path.resolve(path.join(os.tmpdir(), 'fixture-profile-root'));
  const missing = path.join(root, 'missing', 'profile');
  const lstat = async (candidate) => {
    if (candidate === missing || candidate === path.join(root, 'missing')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { isSymbolicLink: () => false };
  };
  assert.equal(await probeCloudFilesAncestorAsync(missing, {
    lstat,
    probe: async (candidate) => candidate === root ? 'cloud-files' : 'safe-local',
  }), 'cloud-files');
  assert.equal(await probeCloudFilesAncestorAsync(missing, {
    lstat: async (candidate) => candidate === root
      ? { isSymbolicLink: () => true }
      : lstat(candidate),
    probe: async () => 'safe-local',
  }), 'unknown');
  assert.equal(await probeCloudFilesAncestorAsync(missing, { lstat, probe: async () => 'unknown' }), 'unknown');
});

test('SafeProfile: runner lento (>250ms, <2000ms) resolve safe-local com o budget novo nas duas checagens', async () => {
  // Fake runner honoring the timeout it receives: answers after 900ms with
  // the ordinary-file wording (existing path) — the old 250ms budget would
  // have timed out to 'unknown' and refused every fallback (diag 70924).
  const slowRunner = async (executable, args, timeoutMs) => {
    assert.equal(args[0], 'reparsepoint');
    await new Promise((resolve) => setTimeout(resolve, 900));
    if (timeoutMs < 900) return { status: null, timedOut: true };
    return { status: 1, stdout: '', stderr: 'Error 4390: The file or directory is not a reparse point.' };
  };
  // 1) Direct file probe with the DEFAULT budget resolves safe-local.
  assert.equal(
    await probeProfileFileSafetyAsync('C:\\local\\file.txt', undefined, slowRunner, 'win32'),
    'safe-local',
    'default budget must tolerate a >250ms cold fsutil spawn',
  );
  // 2) Ancestor probe (both configure checks use it) resolves safe-local too.
  const ancestors = ['C:\\local\\televault', 'C:\\local'];
  const lstat = async () => ({ isSymbolicLink: () => false });
  assert.equal(
    await probeCloudFilesAncestorAsync('C:\\local\\televault\\profile', {
      lstat,
      probe: (candidate) => probeProfileFileSafetyAsync(candidate, undefined, slowRunner, 'win32'),
    }),
    'safe-local',
  );
  void ancestors;
});

test('SafeProfile: configure async com runner lento redireciona em vez de lancar SafeProfileUnavailable', async () => {
  const original = 'C:/Users/test/AppData/Roaming/televault';
  const fallback = path.win32.join('C:/Users/test/AppData/Local', 'televault', 'profile');
  const app = fakeApp(original);
  const prepared = [];
  // isCloudFilesPathAsync backed by the slow runner semantics via the real
  // ancestor probe is covered above; here the injected tri-state probe
  // simulates the slow-but-local answers the new budget now admits.
  const result = await configureElectronUserDataAsync({
    app,
    platform: 'win32',
    localAppData: 'C:/Users/test/AppData/Local',
    additionalSourcePaths: [path.win32.join(original, 'dados')],
    isCloudFilesPathAsync: async (candidate) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return candidate === original ? true : candidate === fallback ? false : null;
    },
    ensureDirectoryAsync: async (candidate) => { prepared.push(candidate); },
  });
  assert.equal(result.redirected, true);
  assert.equal(result.activePath, fallback);
  assert.deepEqual(prepared, [fallback]);
  assert.deepEqual(app.setCalls, [fallback]);
});
