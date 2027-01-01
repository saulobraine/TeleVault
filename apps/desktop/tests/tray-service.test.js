'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const TRAY_PATH = path.resolve(__dirname, '..', 'src', 'main', 'tray-service.js');

function loadTrayServiceWithMocks() {
  const state = {
    tooltip: '',
    template: null,
    events: new Map(),
    destroyed: false,
    iconPath: null,
    iconSize: null,
    trayIcon: null,
  };

  const mockElectron = {
    nativeImage: {
      createFromPath(iconPath) {
        state.iconPath = iconPath;
        return {
          resize(size) {
            state.iconSize = size;
            return { mockedIcon: true };
          },
        };
      },
    },
    Menu: {
      buildFromTemplate(template) {
        return { template };
      },
    },
    Tray: class MockTray {
      constructor(icon) {
        state.trayIcon = icon;
      }
      setToolTip(tip) {
        state.tooltip = tip;
      }
      setContextMenu(menu) {
        state.template = menu.template;
      }
      on(event, handler) {
        state.events.set(event, handler);
      }
      destroy() {
        state.destroyed = true;
      }
    },
  };

  const origLoad = Module._load;
  delete require.cache[TRAY_PATH];
  Module._load = function patchedLoad(request) {
    if (request === 'electron') return mockElectron;
    return origLoad.apply(this, arguments);
  };
  try {
    const { TrayService } = require(TRAY_PATH);
    return { TrayService, state };
  } finally {
    Module._load = origLoad;
    delete require.cache[TRAY_PATH];
  }
}

test('TrayService busca o ícone em desktop/assets, sem subir para fora da raiz do aplicativo', () => {
  const { TrayService, state } = loadTrayServiceWithMocks();
  const noop = () => {};
  const tray = new TrayService(noop, noop, noop, noop);

  tray.create();

  assert.equal(state.iconPath, path.resolve(__dirname, '..', 'assets', 'icon.png'));
  assert.deepEqual(state.iconSize, { width: 16, height: 16 });
  assert.deepEqual(state.trayIcon, { mockedIcon: true });
});

test('TrayService em modo rclone exibe status de letra e acoes Montar/Desmontar', () => {
  const { TrayService, state } = loadTrayServiceWithMocks();
  const calls = { open: 0, mount: 0, unmount: 0, quit: 0 };
  const tray = new TrayService(
    () => { calls.open += 1; },
    () => { calls.mount += 1; },
    () => { calls.unmount += 1; },
    () => { calls.quit += 1; },
  );

  tray.create();
  assert.equal(state.tooltip, 'TeleVault — Desmontado');
  const mountItem = state.template.find((item) => item.label === 'Montar');
  assert.ok(mountItem, 'deve exibir acao Montar quando desmontado');
  mountItem.click();
  assert.equal(calls.mount, 1);

  tray.setStatus({ mounted: true, mode: 'rclone', syncRootPath: null });
  assert.equal(state.tooltip, 'TeleVault — Montado (letra)');
  assert.ok(state.template.some((item) => item.label === 'Status: Montado (letra)' && item.enabled === false));
  const unmountItem = state.template.find((item) => item.label === 'Desmontar');
  assert.ok(unmountItem, 'deve exibir acao Desmontar quando montado em rclone');
  unmountItem.click();
  assert.equal(calls.unmount, 1);
});

test('TrayService em modo cfapi exibe status nativo, pasta sincronizada e acoes Conectar/Desconectar', () => {
  const { TrayService, state } = loadTrayServiceWithMocks();
  const calls = { open: 0, mount: 0, unmount: 0, quit: 0 };
  const syncPath = 'C:\\Users\\Baggute\\TeleVault';
  const tray = new TrayService(
    () => { calls.open += 1; },
    () => { calls.mount += 1; },
    () => { calls.unmount += 1; },
    () => { calls.quit += 1; },
  );

  tray.create();
  tray.setStatus({ mounted: true, mode: 'cfapi', syncRootPath: syncPath });

  assert.match(state.tooltip, /TeleVault — Sincronizado \(Nativo\)/);
  assert.ok(state.tooltip.includes('(TeleVault)'), 'tooltip deve mostrar apenas o nome da pasta sincronizada');
  assert.equal(state.tooltip.includes(syncPath), false);
  assert.ok(state.template.some((item) => item.label === 'Status: Sincronizado (Nativo)' && item.enabled === false));
  assert.ok(state.template.some((item) => item.label === 'Pasta: TeleVault' && item.enabled === false));

  const disconnectItem = state.template.find((item) => item.label === 'Desconectar');
  assert.ok(disconnectItem, 'deve exibir acao Desconectar em modo cfapi conectado');
  assert.equal(state.template.some((item) => item.label === 'Desmontar'), false);
  disconnectItem.click();
  assert.equal(calls.unmount, 1);

  const openItem = state.template.find((item) => item.label === 'Abrir');
  assert.ok(openItem);
  openItem.click();
  assert.equal(calls.open, 1);

  tray.setStatus({ mounted: false, mode: 'cfapi', syncRootPath: syncPath });
  assert.equal(state.tooltip, 'TeleVault — Desconectado (Nativo)');
  assert.ok(state.template.some((item) => item.label === 'Status: Desconectado (Nativo)' && item.enabled === false));
  assert.ok(state.template.some((item) => item.label === 'Pasta: TeleVault' && item.enabled === false));

  const connectItem = state.template.find((item) => item.label === 'Conectar');
  assert.ok(connectItem, 'deve exibir acao Conectar em modo cfapi desconectado');
  assert.equal(state.template.some((item) => item.label === 'Montar'), false);
  connectItem.click();
  assert.equal(calls.mount, 1);

  const quitItem = state.template.find((item) => item.label === 'Sair');
  assert.ok(quitItem);
  quitItem.click();
  assert.equal(calls.quit, 1);

  tray.destroy();
  assert.equal(state.destroyed, true);
});
