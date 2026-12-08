'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Engine } = require('../src/engine');
const { OptionsManager } = require('../src/engine/options-manager');

const DESKTOP_ROOT = path.resolve(__dirname, '..');

function makeEngine(dir, cfgOverrides = {}, nativeMount = null) {
  let cfg = {
    apiId: '1',
    apiHash: 'h',
    session: 's',
    channel: { type: 'channel', id: '100', hash: '200' },
    vault: { salt: 'aa', check: 'bb' },
    masterKey: Buffer.alloc(32, 7).toString('base64'),
    ...cfgOverrides,
  };
  const engine = new Engine({
    dataDir: dir,
    rclonePath: 'rclone',
    config: cfg,
    saveConfig: (next) => { cfg = { ...next }; },
    log: () => {},
    nativeMount,
  });
  engine.vaultDesbloquear = async () => {};
  engine.vaultStatus = () => 'desbloqueado';
  engine._ensureServerForMount = async () => {};
  engine.server = { close: async () => {}, setMaxUploads: () => 4 };
  return engine;
}

test('win32: Engine._configuredMountMode() sempre retorna cfapi mesmo com config rclone ou auto', (t) => {
  if (process.platform !== 'win32') return t.skip('Teste específico win32');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-win-native-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const engineRclone = makeEngine(dir, { mountMode: 'rclone', modoMontagem: 'rclone' });
  assert.equal(engineRclone._configuredMountMode(), 'cfapi');

  const engineAuto = makeEngine(dir, { mountMode: 'auto', modoMontagem: 'auto' });
  assert.equal(engineAuto._configuredMountMode(), 'cfapi');
});

test('win32: Engine.mount() usa exclusivamente _nativeMount mesmo com config rclone e nunca chama mounter.mount()', async (t) => {
  if (process.platform !== 'win32') return t.skip('Teste específico win32');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-win-native-mount-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let nativeStarts = 0;
  let running = false;
  let rcloneCalls = 0;
  const nativeMount = {
    get running() { return running; },
    syncRootPath: path.join(dir, 'TeleVault'),
    async start() {
      nativeStarts += 1;
      running = true;
      return true;
    },
    async stop() {
      running = false;
    },
  };

  const engine = makeEngine(dir, { mountMode: 'rclone', modoMontagem: 'rclone' }, nativeMount);
  engine.mounter.mount = async () => {
    rcloneCalls += 1;
    throw new Error('mounter.mount() NUNCA deve ser chamado no win32');
  };

  await engine.mount('T');
  assert.equal(nativeStarts, 1);
  assert.equal(rcloneCalls, 0);
  assert.equal(engine.status, 'montado');

  await engine.unmount();
  assert.equal(running, false);
});

test('win32: Engine.mount() falha com erro claro se _nativeMount nao iniciar e nunca faz fallback para rclone', async (t) => {
  if (process.platform !== 'win32') return t.skip('Teste específico win32');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-win-native-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let rcloneCalls = 0;
  const failingNative = {
    running: false,
    syncRootPath: path.join(dir, 'TeleVault'),
    async start() { return false; },
    async stop() {},
  };

  const engine = makeEngine(dir, { mountMode: 'rclone' }, failingNative);
  engine.mounter.mount = async () => {
    rcloneCalls += 1;
    return { letter: 'T', mode: 'rclone', mountPath: 'T:\\' };
  };

  await assert.rejects(() => engine.mount('T'), /Cloud Files|nativo|CfApi/i);
  assert.equal(rcloneCalls, 0);
});

test('win32: OptionsManager.read e apply normalizam modoMontagem para cfapi', async (t) => {
  if (process.platform !== 'win32') return t.skip('Teste específico win32');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-win-opt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let cfg = { modoMontagem: 'rclone', mountMode: 'rclone' };
  const manager = new OptionsManager({
    dataDir: dir,
    getConfig: () => cfg,
    saveConfig: (next) => { cfg = { ...next }; },
    getServer: () => null,
    getMounter: () => ({ cacheDir: path.join(dir, 'cache'), letter: '' }),
    getStatus: () => 'desconectado',
    getVaultStatus: () => 'bloqueado',
    hasApi: () => true,
    setMiniaturas: () => {},
    mount: async () => {},
    unmount: async () => {},
    startServer: async () => {},
    emit: () => {},
    log: () => {},
  });

  assert.equal(manager.read().modoMontagem, 'cfapi');
  const applied = await manager.apply({ modoMontagem: 'rclone' });
  assert.equal(applied.modoMontagem, 'cfapi');
  assert.equal(cfg.modoMontagem, 'cfapi');
});

test('renderer drive-view oculta seletor de letra em modo nativo e style.css aplica polimentos da Iris', () => {
  const driveViewSrc = fs.readFileSync(path.join(DESKTOP_ROOT, 'renderer', 'modules', 'drive-view.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(DESKTOP_ROOT, 'renderer', 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(DESKTOP_ROOT, 'renderer', 'style.css'), 'utf8');

  assert.match(driveViewSrc, /driveLetterLabel|driveLetterSelectWrap|toggleHidden\(['"]driveLetter/);
  // 64a5623 removed the 'CLOUD FILES API (NATIVO)' subtitle label from drive-view.ts.
  // The native-mode contract is now the mode label the view actually renders.
  assert.match(driveViewSrc, /_resolveModeLabel/);
  assert.match(driveViewSrc, /'Nativo'/);
  assert.match(htmlSrc, /Cloud Files API \(Nativo\)/);
  assert.match(htmlSrc, /id="driveLetterLabel"/);
  assert.match(htmlSrc, /id="driveLetterSelectWrap"/);
  assert.match(cssSrc, /\.bot-repeater-row input\s*\{[^}]*background:\s*var\(--lowest\)/i);
  assert.match(cssSrc, /\.kpi-sub\s*\{[^}]*margin-top:\s*([6-9]|\d{2})px/i);
});
