'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { runSyncPreviewOnlyWithDeps, buildReadOnlySidecarWithDeps, runReadOnlySidecarScan } = require('../src/main/sync-preview-only');
const { CfApiManager } = require('../src/cfapi');

function makePreviewDeps(overrides = {}) {
  const calls = { buildSidecar: 0, loadProfile: 0, preview: 0, setUserData: [], ready: 0, lock: 0 };
  return {
    calls,
    deps: {
      async createIsolatedUserData() { return { path: path.join(os.tmpdir(), 'tv-preview-only-temp'), log() {} }; },
      async probeSafeLocal() { return 'safe-local'; },
      setUserData(value) { calls.setUserData.push(value); },
      async waitForReady() { calls.ready++; },
      requestSingleInstanceLock() { calls.lock++; return true; },
      buildReadOnlySidecar() { calls.buildSidecar++; return path.join(os.tmpdir(), 'readonly-sidecar.exe'); },
      async loadProfile(sourceProfile) {
        calls.loadProfile++;
        return { dataDir: sourceProfile, syncRootPath: 'C:\\SyncRoot', masterKey: Buffer.alloc(32, 1) };
      },
      async probeSyncRootSafety() { return 'safe-local'; },
      async preview() {
        calls.preview++;
        return [
          { path: 'docs/a.txt', status: 'upload-eligible', reason: 'local-only-change' },
          { path: 'docs/b.txt', status: 'skipped-unknown', reason: 'placeholder-state-unknown' },
        ];
      },
      ...overrides,
    },
  };
}

test('main routes --sync-preview-only before normal Engine/bootstrap and profile auto-resume', () => {
  const source = fs.readFileSync(path.join(__dirname, '../main.ts'), 'utf8');
  const previewBranch = source.indexOf("process.argv.includes('--sync-preview-only')");
  const normalBranch = source.indexOf('void bootstrapNormalApp().catch');
  assert.ok(previewBranch >= 0 && normalBranch > previewBranch);
  const previewRequire = source.indexOf("require('./src/main/sync-preview-only')");
  assert.ok(previewRequire > previewBranch && previewRequire < normalBranch);
});

test('preview-only module has no Engine, lifecycle, job executor or uploader dependency', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/sync-preview-only.js'), 'utf8');
  assert.doesNotMatch(source, /new Engine|CfApiLifecycle|SyncJobService|CfApiRemoteBridge|startDriveSyncJob|cancelDriveSyncJob/);
});

test('preview-only unknown source is rejected before config reads or file enumeration', async () => {
  const source = path.join(os.tmpdir(), 'unsafe-source-profile');
  const { deps, calls } = makePreviewDeps({
    async probeSafeLocal(target) { return target === source ? 'unknown' : 'safe-local'; },
  });
  const result = await runSyncPreviewOnlyWithDeps(deps, source);
  assert.deepEqual(result, { status: 'blocked', items: [], reason: 'source-profile-not-local' });
  assert.equal(calls.buildSidecar, 0, 'unknown source must not trigger a build or inspect files');
  assert.equal(calls.loadProfile, 0, 'unknown source must not read config or credentials');
  assert.equal(calls.preview, 0, 'unknown source must not scan or enumerate SyncRoot');
});

test('Cloud Files and unknown SyncRoot ancestors block before sidecar build or enumeration', async () => {
  const source = path.join(os.tmpdir(), 'safe-source-profile');
  for (const [safety, expectedReason] of [
    ['cloud-files', 'sync-root-cloud-files'],
    ['unknown', 'sync-root-safety-unknown'],
  ]) {
    const { deps, calls } = makePreviewDeps({ async probeSyncRootSafety() { return safety; } });
    const result = await runSyncPreviewOnlyWithDeps(deps, source);
    assert.deepEqual(result, { status: 'blocked', items: [], reason: expectedReason });
    assert.equal(calls.loadProfile, 1, 'profile was read only after its independent safe-local proof');
    assert.equal(calls.buildSidecar, 0, 'unsafe SyncRoot must not start a sidecar');
    assert.equal(calls.preview, 0, 'unsafe SyncRoot must not be traversed or enumerated');
  }
});

test('failed temporary sidecar build blocks before Telegram, sidecar, or directory scan', async () => {
  const source = path.join(os.tmpdir(), 'safe-source-profile');
  const { deps, calls } = makePreviewDeps({
    buildReadOnlySidecar() { calls.buildSidecar++; throw new Error('readonly-sidecar-build-failed'); },
  });
  const result = await runSyncPreviewOnlyWithDeps(deps, source);
  assert.deepEqual(result, { status: 'blocked', items: [], reason: 'readonly-sidecar-build-failed' });
  assert.equal(calls.loadProfile, 1, 'safe-local config may be read to validate source and SyncRoot paths');
  assert.equal(calls.preview, 0, 'no Telegram, sidecar, or directory scanning begins after build failure');
});

test('preview-only returns only relative path/status/reason and never invokes Engine/job/lifecycle actions', async () => {
  const source = path.join(os.tmpdir(), 'safe-source-profile');
  const { deps, calls } = makePreviewDeps();
  const result = await runSyncPreviewOnlyWithDeps(deps, source);
  assert.deepEqual(result, {
    status: 'ready',
    items: [
      { path: 'docs/a.txt', status: 'upload-eligible', reason: 'local-only-change' },
      { path: 'docs/b.txt', status: 'skipped-unknown', reason: 'placeholder-state-unknown' },
    ],
  });
  assert.ok(result.items.every((item) => !path.isAbsolute(item.path) && !/^[a-z]:/i.test(item.path)));
  assert.equal(calls.buildSidecar, 1);
  assert.equal(calls.loadProfile, 1);
  assert.equal(calls.preview, 1);
  assert.equal(calls.ready, 1);
  assert.equal(calls.lock, 1);
});

test('read-only sidecar build uses unique TEMP targets and never writes vendor/bin', () => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preview-build-test-'));
  const targets = [];
  try {
    for (let i = 0; i < 2; i++) {
      const exe = buildReadOnlySidecarWithDeps(isolated, ({ crateDir, manifestPath, cargoTargetDir }) => {
        assert.ok(fs.existsSync(manifestPath));
        assert.ok(crateDir.includes(path.join('vendor', 'televault-cfapi')));
        targets.push(cargoTargetDir);
        const output = path.join(cargoTargetDir, 'release', 'televault-cfapi.exe');
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, 'fixture executable marker');
        return { status: 0 };
      });
      assert.ok(exe.startsWith(isolated));
      assert.ok(exe.endsWith(path.join('release', 'televault-cfapi.exe')));
      assert.ok(!exe.includes(path.join('vendor', 'televault-cfapi', 'bin')));
    }
    assert.equal(new Set(targets).size, 2, 'each build gets a unique CARGO_TARGET_DIR');
    assert.throws(
      () => buildReadOnlySidecarWithDeps(isolated, () => ({ status: 101 }), () => true),
      /readonly-sidecar-build-failed/,
      'an unavailable/failed Rust build must block preview before any profile scan',
    );
  } finally {
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test('registered-root query failure stops before any directory scan and still shuts down read-only sidecar', async () => {
  let scans = 0;
  let shutdowns = 0;
  const manager = {
    async startReadOnly() { throw new Error('readonly-syncroot-registered'); },
    async sendCommand() { assert.fail('scan must not send commands'); },
    async shutdownReadOnly() { shutdowns++; },
  };
  await assert.rejects(
    () => runReadOnlySidecarScan(manager, async () => { scans++; return []; }),
    /readonly-syncroot-registered/,
  );
  assert.equal(scans, 0);
  assert.equal(shutdowns, 1);
});

test('read-only manager requires and selects a separate sidecar override while normal mode stays packaged', () => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preview-sidecar-test-'));
  const override = path.join(isolated, 'televault-cfapi.exe');
  fs.writeFileSync(override, 'read-only sidecar fixture');
  try {
    const manager = new CfApiManager({ syncRootPath: 'C:\\SyncRoot', readOnlySidecarPath: override, log() {} });
    assert.equal(manager.resolveSidecarPath(true), override);
    assert.notEqual(manager.resolveSidecarPath(), override, 'normal mode must ignore the read-only override');
    const missing = new CfApiManager({ syncRootPath: 'C:\\SyncRoot', log() {} });
    assert.throws(() => missing.resolveSidecarPath(true), /separately built sidecar/);
  } finally {
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test('read-only sidecar startup uses the explicit override and only sets an in-memory root', async () => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preview-sidecar-start-'));
  const root = 'C:\\SyncRoot';
  const override = path.join(isolated, 'televault-cfapi.exe');
  fs.writeFileSync(override, 'read-only sidecar fixture');
  try {
    const manager = new CfApiManager({
      syncRootPath: root,
      readOnlySidecarPath: override,
      driveServer: null,
      telegramStorage: null,
      indexStore: null,
      log() {},
    });
    const commands = [];
    manager.launchSidecar = async (readOnly) => {
      assert.equal(readOnly, true);
      assert.equal(manager.resolveSidecarPath(readOnly), override);
    };
    manager.waitForReady = async () => {};
    manager.sendCommand = async (command) => {
      commands.push(command);
      return command.action === 'setReadOnlyRoot' ? { readOnly: true } : { registered: false };
    };
    await manager.startReadOnly();
    await manager.shutdownReadOnly();
    assert.deepEqual(commands, [
      { action: 'setReadOnlyRoot', path: root },
      { action: 'querySyncRootRegistration', path: root },
    ]);

    const registeredManager = new CfApiManager({
      syncRootPath: root, readOnlySidecarPath: override, driveServer: null, telegramStorage: null, indexStore: null, log() {},
    });
    const registrationChecks = [];
    registeredManager.launchSidecar = async () => {};
    registeredManager.waitForReady = async () => {};
    registeredManager.sendCommand = async (command) => {
      registrationChecks.push(command.action);
      return command.action === 'setReadOnlyRoot' ? { readOnly: true } : { registered: true };
    };
    await assert.rejects(registeredManager.startReadOnly(), /readonly-syncroot-registered/);
    assert.deepEqual(registrationChecks, ['setReadOnlyRoot', 'querySyncRootRegistration']);
  } finally {
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});

test('preview-only removes the isolated user-data dir on success and on block', async () => {
  const source = path.join(os.tmpdir(), 'safe-source-profile');
  for (const mode of ['ready', 'blocked']) {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-preview-cleanup-'));
    fs.writeFileSync(path.join(isolated, 'preview.log'), 'x');
    const { deps } = makePreviewDeps({
      async createIsolatedUserData() { return { path: isolated, log() {} }; },
      ...(mode === 'blocked' ? { async probeSyncRootSafety() { return 'unknown'; } } : {}),
    });
    const result = await runSyncPreviewOnlyWithDeps(deps, source);
    assert.equal(result.status, mode === 'ready' ? 'ready' : 'blocked');
    assert.equal(fs.existsSync(isolated), false, `isolated dir must be removed (${mode})`);
  }
});


test('preview-only e dev-only: caminho empacotado (.asar) e recusado antes de qualquer build', () => {
  const { isPackagedAppPath, buildReadOnlySidecarWithDeps } = require('../src/main/sync-preview-only');
  assert.equal(typeof isPackagedAppPath, 'function');
  assert.equal(isPackagedAppPath(path.join('resources', 'app.asar', 'src', 'main')), true);
  assert.equal(isPackagedAppPath(path.join('repo', 'apps', 'desktop', 'src', 'main')), false);
  let builds = 0;
  assert.throws(
    () => buildReadOnlySidecarWithDeps(os.tmpdir(), () => { builds++; return { status: 0 }; }, () => true, path.join('resources', 'app.asar', 'vendor', 'televault-cfapi')),
    /preview-only-dev-only/,
  );
  assert.equal(builds, 0);
});
