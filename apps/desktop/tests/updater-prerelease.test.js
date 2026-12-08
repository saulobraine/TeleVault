'use strict';

/**
 * Pre-release toggle + portable guard on the updater.
 *
 * Covers three contracts:
 *  1. AutoUpdaterService.allowPrerelease follows the persisted preference and
 *     can be flipped at runtime without a restart.
 *  2. initialize() seeds it from UpdaterOptions.allowPrerelease (absent = false).
 *  3. A portable build never instantiates the updater at all, because the
 *     electron-builder portable target unpacks into %TEMP% and the download is
 *     discarded there.
 *
 * No network: the electron-updater module is replaced with a fake in require.cache.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const UPDATER_PATH = require.resolve('electron-updater');

/** Minimal fake autoUpdater installed under the real module id. */
function installFakeAutoUpdater() {
  const fake = {
    allowPrerelease: false,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checks: 0,
    listeners: {},
    checkForUpdatesAndNotify: async () => { fake.checks++; },
    quitAndInstall: () => {},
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

/** Fresh service wired to a fake updater; never triggers a startup check. */
function serviceWithFake(fake) {
  const { AutoUpdaterService } = require('../src/updater');
  const svc = new AutoUpdaterService();
  svc._app = { isPackaged: false, getVersion: () => '1.4.0' };
  svc.getAutoUpdater();            // bind the fake before setup so nothing lazy-loads later
  svc._autoUpdater = fake;
  return svc;
}

test('setAllowPrerelease flips the live updater flag and the getter reflects it', () => {
  const env = installFakeAutoUpdater();
  try {
    const svc = serviceWithFake(env.fake);
    assert.equal(svc.getAllowPrerelease(), false, 'default is off');

    svc.setAllowPrerelease(true);
    assert.equal(env.fake.allowPrerelease, true);
    assert.equal(svc.getAllowPrerelease(), true);

    svc.setAllowPrerelease(false);
    assert.equal(env.fake.allowPrerelease, false);
    assert.equal(svc.getAllowPrerelease(), false);
  } finally {
    env.restore();
  }
});

test('initialize applies the persisted preference; absent means false', () => {
  const env = installFakeAutoUpdater();
  try {
    const { AutoUpdaterService } = require('../src/updater');

    const on = new AutoUpdaterService();
    on.getAutoUpdater();
    on._autoUpdater = env.fake;
    on.initialize({ app: { isPackaged: false }, allowPrerelease: true, log: () => {} });
    assert.equal(env.fake.allowPrerelease, true, 'config ligado -> allowPrerelease true');

    const off = new AutoUpdaterService();
    env.fake.allowPrerelease = true;         // prove initialize actually resets it
    off.getAutoUpdater();
    off._autoUpdater = env.fake;
    off.initialize({ app: { isPackaged: false }, log: () => {} });
    assert.equal(env.fake.allowPrerelease, false, 'ausente -> allowPrerelease false (default)');
  } finally {
    env.restore();
  }
});

test('a flag set before the updater is loaded survives the lazy require', () => {
  const env = installFakeAutoUpdater();
  try {
    const { AutoUpdaterService } = require('../src/updater');
    const svc = new AutoUpdaterService();
    svc.setAllowPrerelease(true);            // updater not bound yet
    const loaded = svc.getAutoUpdater();     // now it loads the fake
    assert.equal(loaded.allowPrerelease, true, 'pre-bound preference must be applied on load');
  } finally {
    env.restore();
  }
});

// ---- portable guard ----------------------------------------------------

/** Require a fresh ApplicationBootstrap with a clean module graph. */
function freshBootstrap() {
  const resolved = require.resolve('../src/main/application-bootstrap');
  delete require.cache[resolved];
  return require('../src/main/application-bootstrap').ApplicationBootstrap;
}

test('portable build: _initAutoUpdater logs the reason and never instantiates the updater', () => {
  const previous = process.env.PORTABLE_EXECUTABLE_DIR;
  process.env.PORTABLE_EXECUTABLE_DIR = path.join('C:', 'Temp', 'portable-guid');
  try {
    const ApplicationBootstrap = freshBootstrap();
    const logs = [];
    const boot = Object.create(ApplicationBootstrap.prototype);
    boot._log = (line) => logs.push(String(line));
    boot._engine = null;
    boot._autoUpdater = null;

    boot._initAutoUpdater();

    assert.equal(boot._autoUpdater, null, 'portable must not construct AutoUpdaterService');
    assert.ok(
      logs.some((line) => line.includes('build portable') && line.includes('temporário')),
      `expected the portable reason in logs, got: ${JSON.stringify(logs)}`,
    );
  } finally {
    if (previous === undefined) delete process.env.PORTABLE_EXECUTABLE_DIR;
    else process.env.PORTABLE_EXECUTABLE_DIR = previous;
  }
});

test('non-portable build still takes the app-update.yml path', () => {
  const previous = process.env.PORTABLE_EXECUTABLE_DIR;
  delete process.env.PORTABLE_EXECUTABLE_DIR;
  try {
    const ApplicationBootstrap = freshBootstrap();
    const logs = [];
    const boot = Object.create(ApplicationBootstrap.prototype);
    boot._log = (line) => logs.push(String(line));
    boot._engine = null;
    boot._autoUpdater = null;

    boot._initAutoUpdater();

    assert.ok(
      logs.some((line) => line.includes('app-update.yml ausente')),
      `expected the feed check to run, got: ${JSON.stringify(logs)}`,
    );
    assert.ok(
      !logs.some((line) => line.includes('build portable')),
      'portable guard must not fire without the env var',
    );
  } finally {
    if (previous !== undefined) process.env.PORTABLE_EXECUTABLE_DIR = previous;
  }
});
