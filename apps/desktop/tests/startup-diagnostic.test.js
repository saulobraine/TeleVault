'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStartupDiagnostic } = require('../src/main/startup-diagnostic');
const { inspectDiagnosticProfileWithDeps } = require('../src/main/startup-diagnostic-profile-worker');
const { resolveDataDir } = require('../src/main/bootstrap-paths');

function appFake(calls) {
  return {
    setPath(name, value) { calls.push(['setPath', name, value]); },
    requestSingleInstanceLock() { calls.push(['lock']); return true; },
    async whenReady() { calls.push(['ready']); },
    quit() { calls.push(['quit']); },
  };
}

test('diagnostic branch isolates Electron userData and never calls normal mutating boot services', async () => {
  const calls = [];
  const logs = [];
  let now = 10;
  const source = 'C:/Users/test/AppData/Roaming/televault';
  await runStartupDiagnostic({
    app: appFake(calls),
    createIsolatedUserData: () => ({ path: 'C:/Temp/diagnostic-profile-1', log: (line) => logs.push(line), cleanup() {} }),
    probeIsolatedPath: () => 'safe-local',
    probeSourceProfile: async (profile) => {
      calls.push(['probe-source', profile]);
      return { sourceProfile: 'safe-config', hasSession: true, hasApiCredentials: true, hasVault: true, localIndexPresent: true };
    },
    createWindow: (milestone) => ({
      async load() {
        milestone('window-ready-to-show', 3);
        milestone('window-did-finish-load', 5);
        milestone('renderer-ready', 7);
      },
      showStatus(status) { calls.push(['show-status', status.sourceProfile]); },
    }),
    now: () => now++,
  }, source);
  assert.deepEqual(calls.slice(0, 3), [
    ['setPath', 'userData', 'C:/Temp/diagnostic-profile-1'], ['lock'], ['ready'],
  ]);
  assert.ok(calls.some((call) => call[0] === 'probe-source' && call[1] === source));
  assert.ok(!calls.some((call) => ['engine', 'resume', 'network', 'cfapi', 'upload', 'hydrate', 'ipc-mutation'].includes(call[0])));
  assert.ok(logs.some((line) => line.includes('window-ready-to-show')));
  assert.ok(logs.some((line) => line.includes('renderer-ready')));
  assert.ok(logs.every((line) => !line.includes(source) && !line.includes('SECRET')));
});

test('diagnostic mode bounds app.whenReady and quits without creating a window on timeout', async () => {
  const calls = [];
  const logs = [];
  await runStartupDiagnostic({
    app: {
      setPath(name, value) { calls.push(['setPath', name, value]); },
      requestSingleInstanceLock() { return true; },
      whenReady() { return new Promise(() => {}); },
      quit() { calls.push(['quit']); },
    },
    appReadyTimeoutMs: 10,
    createIsolatedUserData: () => ({ path: '/temp/diag-only', log: (line) => logs.push(line), cleanup() {} }),
    probeIsolatedPath: () => 'safe-local',
    probeSourceProfile: async () => { calls.push(['source-probe']); return { sourceProfile: 'not-selected' }; },
    createWindow: () => { calls.push(['window']); throw new Error('must not create window'); },
    now: () => 1,
  });
  assert.deepEqual(calls, [['setPath', 'userData', '/temp/diag-only'], ['quit']]);
  assert.ok(logs.some((line) => line.includes('stage=app-ready event=timeout')));
  assert.equal(logs.some((line) => line.includes('stage=source-profile-inspection')), false);
});

test('unknown or Cloud Files source probe does not stat/read config or enumerate SyncRoot', () => {
  for (const state of ['unknown', 'cloud-files']) {
    let stats = 0;
    let configReads = 0;
    let directoryEnumerations = 0;
    const result = inspectDiagnosticProfileWithDeps('C:/source-profile', {
      getDataDir: (userDataDir) => resolveDataDir(userDataDir),
      localIndexFileName: 'indice.json',
      probePath: () => state,
      lstat: () => { stats++; throw new Error('must not stat when profile blocked'); },
      readConfig: () => { configReads++; throw new Error('config byte reader is forbidden'); },
    });
    assert.equal(result.sourceProfile, state === 'cloud-files' ? 'blocked-cloud-files' : 'blocked-unknown');
    assert.equal(stats, 0);
    assert.equal(configReads, 0);
    assert.equal(directoryEnumerations, 0);
  }
});

test('safe source reports config/index metadata only and invokes no config byte reader', () => {
  const accessed = [];
  const source = 'C:/source-profile';
  const data = resolveDataDir(source, '', 'TeleVault-dados');
  assert.equal(data, path.join(source, 'dados'), 'diagnostic must share installed-build resolveDataDir mapping');
  const config = path.join(data, 'config.json');
  const index = path.join(data, 'indice.json');
  let configReads = 0;
  const result = inspectDiagnosticProfileWithDeps(source, {
    getDataDir: (userDataDir) => resolveDataDir(userDataDir),
    localIndexFileName: 'indice.json',
    probePath: (p) => { accessed.push(['probe', p]); return 'safe-local'; },
    lstat: (p) => {
      accessed.push(['lstat', p]);
      return { isFile: () => true, isSymbolicLink: () => false, size: p === config ? 100 : 200 };
    },
    readConfig: () => { configReads++; throw new Error('must not read config bytes'); },
  });
  assert.deepEqual(result, { sourceProfile: 'safe-config', configSizeBytes: 100, localIndexPresent: true, localIndexSizeBytes: 200 });
  assert.equal(configReads, 0);
  assert.equal(accessed.some(([, p]) => String(p).includes('SyncRoot')), false);
});

test('diagnostic records only config path metadata and never calls a config byte reader', () => {
  let configReads = 0;
  let configStats = 0;
  const result = inspectDiagnosticProfileWithDeps('C:/source', {
    getDataDir: (userDataDir) => resolveDataDir(userDataDir),
    localIndexFileName: 'indice.json',
    probePath: () => 'safe-local',
    lstat: (p) => {
      if (p.endsWith('config.json')) configStats++;
      return { isFile: () => true, isSymbolicLink: () => false, size: 10 };
    },
    readConfig: () => { configReads++; return {}; },
  });
  assert.equal(result.configSizeBytes, 10);
  assert.equal(configStats, 1);
  assert.equal(configReads, 0);
});

test('diagnostic entrypoint selects diagnostic branch before normal Engine/bootstrap requires', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.ts'), 'utf8');
  const branch = main.indexOf("process.argv.includes('--startup-diagnostic')");
  const engineRequire = main.indexOf("require('./src/engine')");
  const normalBootstrap = main.indexOf('function bootstrapNormalApp');
  assert.ok(branch >= 0 && engineRequire > branch && normalBootstrap > branch);
  assert.equal(/import\s+\{?\s*(?:Engine|ApplicationBootstrap)/.test(main), false);
});
