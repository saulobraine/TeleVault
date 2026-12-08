'use strict';

/**
 * "Stop checking for updates" switch.
 *
 * Every develop release is a pre-release (1.4.0-dev.N < 1.4.0 in semver), so
 * electron-updater keeps offering the stale stable build no matter which dev
 * tag is installed. This toggle is the user's way out: off means no check, no
 * download, no install.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const UPDATER_PATH = require.resolve('electron-updater');

function installFakeAutoUpdater() {
  const fake = {
    allowPrerelease: false,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checks: 0,
    installs: 0,
    listeners: {},
    checkForUpdatesAndNotify: async () => { fake.checks++; },
    quitAndInstall: () => { fake.installs++; },
    on(event, listener) { (fake.listeners[event] ||= []).push(listener); },
  };
  const previous = require.cache[UPDATER_PATH];
  require.cache[UPDATER_PATH] = {
    id: UPDATER_PATH,
    filename: UPDATER_PATH,
    loaded: true,
    exports: { autoUpdater: fake },
  };
  return {
    fake,
    restore() {
      if (previous) require.cache[UPDATER_PATH] = previous;
      else delete require.cache[UPDATER_PATH];
    },
  };
}

function serviceWithFake(fake) {
  const { AutoUpdaterService } = require('../src/updater');
  const svc = new AutoUpdaterService();
  svc._app = { isPackaged: false, getVersion: () => '1.4.0' };
  svc.getAutoUpdater();
  svc._autoUpdater = fake;
  return svc;
}

// ---- config default ----------------------------------------------------

test('atualizacaoAutomatica defaults to true when the config omits it', () => {
  const {
    OptionsManager,
  } = require('../src/engine/options-manager');
  const config = {};                       // field absent, as in an existing install
  const manager = new OptionsManager({
    dataDir: 'C:\\tmp',
    getConfig: () => config,
    saveConfig: () => {},
    getServer: () => null,
    getMounter: () => ({ cacheDir: 'C:\\tmp\\cache' }),
    getStatus: () => 'desconectado',
    getVaultStatus: () => 'sem-cofre',
    hasApi: () => false,
    setMiniaturas: () => {},
    mount: async () => {},
    unmount: async () => {},
    startServer: async () => {},
    emit: () => {},
    log: () => {},
  });
  assert.equal(manager.read().atualizacaoAutomatica, true, 'absent means enabled');

  config.atualizacaoAutomatica = false;
  assert.equal(manager.read().atualizacaoAutomatica, false, 'explicit false disables');

  config.atualizacaoAutomatica = true;
  assert.equal(manager.read().atualizacaoAutomatica, true);
});

// ---- bootstrap guard ---------------------------------------------------

function freshBootstrap() {
  const resolved = require.resolve('../src/main/application-bootstrap');
  delete require.cache[resolved];
  return require('../src/main/application-bootstrap').ApplicationBootstrap;
}

test('_initAutoUpdater returns early and logs when the user disabled automatic updates', () => {
  const previous = process.env.PORTABLE_EXECUTABLE_DIR;
  delete process.env.PORTABLE_EXECUTABLE_DIR;
  try {
    const ApplicationBootstrap = freshBootstrap();
    const logs = [];
    const boot = Object.create(ApplicationBootstrap.prototype);
    boot._log = (line) => logs.push(String(line));
    boot._autoUpdater = null;
    boot._engine = { config: { atualizacaoAutomatica: false }, setUpdateController: () => { throw new Error('must not wire a controller'); } };

    boot._initAutoUpdater();

    assert.equal(boot._autoUpdater, null, 'disabled must not construct AutoUpdaterService');
    assert.ok(
      logs.some((line) => line.includes('opção do usuário')),
      `expected the user-option reason, got: ${JSON.stringify(logs)}`,
    );
  } finally {
    if (previous !== undefined) process.env.PORTABLE_EXECUTABLE_DIR = previous;
  }
});

test('automatic updates enabled: the bootstrap proceeds past the user guard', () => {
  const previous = process.env.PORTABLE_EXECUTABLE_DIR;
  delete process.env.PORTABLE_EXECUTABLE_DIR;
  try {
    const ApplicationBootstrap = freshBootstrap();
    const logs = [];
    const boot = Object.create(ApplicationBootstrap.prototype);
    boot._log = (line) => logs.push(String(line));
    boot._autoUpdater = null;
    boot._engine = { config: { atualizacaoAutomatica: true }, setUpdateController: () => {} };

    boot._initAutoUpdater();

    assert.ok(
      !logs.some((line) => line.includes('opção do usuário')),
      'enabled must not hit the user guard',
    );
  } finally {
    if (previous !== undefined) process.env.PORTABLE_EXECUTABLE_DIR = previous;
  }
});

// ---- runtime disable ---------------------------------------------------

test('disable() stops checks, downloads and installs on the live updater', async () => {
  const env = installFakeAutoUpdater();
  try {
    const svc = serviceWithFake(env.fake);
    env.fake.autoDownload = true;
    env.fake.autoInstallOnAppQuit = true;

    svc.disable();
    assert.equal(svc.isDisabled(), true);
    assert.equal(env.fake.autoDownload, false, 'no further download');
    assert.equal(env.fake.autoInstallOnAppQuit, false, 'no install on quit');

    // A disabled service never reaches out, even if called directly.
    const status = await svc.checkForUpdates();
    assert.equal(env.fake.checks, 0, 'no update check while disabled');
    assert.equal(status.state, 'idle');
  } finally {
    env.restore();
  }
});

test('download events arriving after disable are ignored', () => {
  const env = installFakeAutoUpdater();
  try {
    const svc = serviceWithFake(env.fake);
    const statuses = [];
    svc._onStatus = (s) => statuses.push(s);
    svc.disable();

    // Simulate an in-flight download that completes after the user turned it off.
    svc._onUpdateAvailable({ version: '1.4.0' });
    svc._onUpdateDownloaded({ version: '1.4.0' });

    assert.deepEqual(statuses, [], 'no status transition may surface while disabled');
  } finally {
    env.restore();
  }
});

test('enable() re-arms the previous policy after disable', () => {
  const env = installFakeAutoUpdater();
  try {
    const svc = serviceWithFake(env.fake);
    svc.disable();
    svc.enable();
    assert.equal(svc.isDisabled(), false);
    assert.equal(env.fake.autoDownload, true);
    assert.equal(env.fake.autoInstallOnAppQuit, true);
  } finally {
    env.restore();
  }
});

test('installUpdate is a no-op while disabled', () => {
  const env = installFakeAutoUpdater();
  try {
    const svc = serviceWithFake(env.fake);
    svc.disable();
    svc.installUpdate();
    assert.equal(env.fake.installs, 0, 'nothing may be installed while disabled');
  } finally {
    env.restore();
  }
});

// ---- runtime toggle (engine level) -------------------------------------

test('setAtualizacaoAutomatica(false) persists and calls disable() without a check', () => {
  const { Engine } = require('../src/engine');
  const saved = [];
  const calls = { disable: 0, enable: 0, check: 0 };
  const controller = {
    setAllowPrerelease: () => false,
    checkForUpdates: async () => { calls.check++; return { state: 'idle', version: null, error: null }; },
    disable: () => { calls.disable++; },
    enable: () => { calls.enable++; },
  };
  // Same harness style as the bootstrap tests: prototype + injected state.
  const engine = Object.create(Engine.prototype);
  engine.config = {};
  engine.saveConfig = (cfg) => saved.push({ ...cfg });
  engine._updateController = controller;
  engine._emit = () => {};

  engine.setAtualizacaoAutomatica(false);

  assert.equal(engine.config.atualizacaoAutomatica, false, 'config persisted');
  assert.equal(saved.length, 1, 'saveConfig called once');
  assert.equal(calls.disable, 1, 'live updater disabled');
  assert.equal(calls.check, 0, 'no checkForUpdates while disabling');

  engine.setAtualizacaoAutomatica(true);
  assert.equal(engine.config.atualizacaoAutomatica, true);
  assert.equal(calls.enable, 1, 're-enabling re-arms the updater');
});
