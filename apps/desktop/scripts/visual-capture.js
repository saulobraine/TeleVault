#!/usr/bin/env node
'use strict';
// Visual parity harness: renders each app screen in Chromium with a fake
// window.api and captures a screenshot, so screens can be compared against the
// Stitch designs. Static analysis cannot see spacing or colour; this can.
//
// Usage: node scripts/visual-capture.js [--out DIR]
// Output: one PNG per screen plus a manifest.json describing what was captured.

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const RENDERER = path.join(ROOT, 'renderer');
const outArgIdx = process.argv.indexOf('--out');
const OUT_DIR = outArgIdx > 0 ? path.resolve(process.argv[outArgIdx + 1]) : path.join(ROOT, '.visual');

/** Screens that exist and the nav entry that activates each. */
const SCREENS = [
  { id: 'screenLogin', nav: null, name: 'entrar-no-telegram', state: 'loggedOut' },
  { id: 'screenDrive', nav: 'unidade', name: 'unidade-montada' },
  { id: 'screenDrive', nav: 'unidade', name: 'desbloquear-cofre', vault: 'bloqueado' },
  { id: 'screenFiles', nav: 'arquivos', name: 'arquivos-no-drive' },
  { id: 'screenTransfers', nav: 'transferencias', name: 'transferencias' },
  { id: 'screenSync', nav: 'sync', name: 'sincronizar' },
  { id: 'screenOptions', nav: null, name: 'opcoes', viaProfile: true },
  { id: 'screenLog', nav: 'registro', name: 'registro' },
  { id: 'screenAudit', nav: 'auditoria', name: 'auditoria' },
];

/** A believable app state so screens render populated, not empty. */
function fakeState() {
  return {
    brand: { appName: 'TeleVault', tagline: 'Cofre criptografado no Telegram', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.3.1' },
    vault: { status: 'desbloqueado', configured: true, unlocked: true, remembered: true, canRemember: true, remoteLocked: false },
    status: 'montado',
    user: { id: 1, name: 'Guilherme', phone: '+55' },
    hasApi: true,
    apiId: '27483716',
    channel: { title: 'TeleVault Storage' },
    mounted: { letter: 'T', mode: 'rclone', mountPath: 'T:\\' },
    letter: 'T',
    cacheSizeGB: 10,
    transfersSimultaneas: 4,
    freeLetters: ['V', 'Z'],
    winfsp: true,
    rclone: true,
    stats: { files: 2457, dirs: 521, bytes: 45982734950 },
    telemetry: {
      dcId: 4, dcLabel: 'DC4 (Amsterdam)', pingMs: 18,
      indexItemsCount: 2457, maxFolderDepth: 6,
      cacheUsedBytes: 5_368_709_120, cacheMaxBytes: 10_737_418_240,
      transferSpeedBps: 44_878_234, pendingSyncCount: 0, queuedUploads: 0,
      categories: { fotos: 1248, videos: 192, audio: 340, docs: 512, binarios: 64, outros: 88 },
    },
    integrity: { ok: true, total: 2457, checkedAt: Date.now(), rootHash: 'a1b2c3d4e5f6' },
    activity: [],
    transferHistory: [],
    log: ['[INFO] Servidor local pronto', '[INFO] Unidade T: montada'],
    dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\televault\\dados',
    sync: { rodando: false, progresso: null, ultimo: Date.now(), marcadas: 4, auto: true, pastas: [], pastasCanais: false, faltantesSync: null },
    previas: { arquivos: 120, bytes: 34_000_000, limite: 10_737_418_240 },
    miniaturas: { ativo: true, rodando: false, feitos: 12, total: 40, atual: null, ligado: true },
    updateStatus: { state: 'idle', version: null, error: null },
    appVersion: '1.3.1',
  };
}

/**
 * The app shows the login screen when there is no session.
 * hasApi stays true because that is the real state for anyone who already
 * saved credentials — and only then does the app show the QR step, which is
 * the default mode the Stitch design documents.
 */
function loggedOutState() {
  const base = fakeState();
  return {
    ...base,
    vault: { ...base.vault, status: 'sem-cofre', configured: false, unlocked: false },
    status: 'desconectado',
    user: null,
    hasApi: true,
    apiId: '27483716',
    channel: null,
    mounted: null,
    stats: { files: 0, dirs: 0, bytes: 0 },
    telemetry: { ...base.telemetry, categories: {} },
  };
}

/** Injects the fake bridge before any renderer script runs. */
function installFakeApi(state) {
  const files = {
    '/': [
      { name: 'ConservasBraine', path: '/ConservasBraine', type: 'dir', size: 0, mtime: null },
      { name: 'Cursos', path: '/Cursos', type: 'dir', size: 0, mtime: null },
      { name: 'Fotos', path: '/Fotos', type: 'dir', size: 0, mtime: null },
      { name: 'relatorio.pdf', path: '/relatorio.pdf', type: 'file', size: 2_411_724, mtime: Date.now() },
      { name: 'backup.zip', path: '/backup.zip', type: 'file', size: 188_743_680, mtime: Date.now() },
    ],
  };
  window.api = {
    estado: async () => ({ ok: true, data: state }),
    opcoes: async () => ({
      ok: true,
      data: { autoMount: true, autoStart: false, miniaturas: true, cacheSizeGB: 10, transfersSimultaneas: 4, modoMontagem: 'rclone', syncRootPath: 'C:\\Users\\demo\\AppData\\Roaming\\Televault', tuning: {} },
    }),
    letras: async () => ({ ok: true, data: ['V', 'Z'] }),
    conversas: async () => ({ ok: true, data: [] }),
    listarArquivos: async (dir) => ({ ok: true, data: { path: dir || '/', entries: files[dir || '/'] || [] } }),
    auditoriaEventos: async () => ({
      ok: true,
      data: {
        events: [
          { id: 'e1', timestamp: Date.now(), level: 'info', category: 'crypto', message: 'Bloco decifrado', verified: true },
          { id: 'e2', timestamp: Date.now() - 60_000, level: 'warn', category: 'sync', message: 'Retry de upload', verified: true },
        ],
        metrics: { totalEventos: 8910, verificados: 8910, falhas: 0, warn: 2, sessionId: '0x4D2A9B8F' },
      },
    }),
    checkForUpdates: async () => ({ ok: true, data: { state: 'idle', version: null, error: null } }),
    aoMudarEstado: () => {},
    aoErro: () => {},
    aoIntegridade: () => {},
    aoAvisoPerfilAntigo: () => {},
    rendererStartupReady: () => {},
  };
  // Anything the views call that we did not stub resolves to an empty success,
  // so a missing stub cannot crash a screen.
  window.api = new Proxy(window.api, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return async () => ({ ok: true, data: null });
    },
  });
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  // The Stitch designs are 2560px wide. Capturing at the same width is the only
  // way a pixel comparison measures the design instead of the viewport.
  const width = Number(process.env.CAPTURE_WIDTH) || 2560;
  const height = Number(process.env.CAPTURE_HEIGHT) || 1440;
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });

  const manifest = [];
  for (const screen of SCREENS) {
    // Fresh load per screen so state does not leak between captures.
    await page.goto('about:blank');
    let st = screen.state === 'loggedOut' ? loggedOutState() : fakeState();
    // A screen can require a specific vault state; the unlock card only exists
    // when the vault is locked, otherwise the screen is legitimately empty.
    if (screen.vault) st = { ...st, vault: { ...st.vault, status: screen.vault } };
    await page.addInitScript(installFakeApi, st);
    await page.goto('file://' + path.join(RENDERER, 'index.html').replace(/\\/g, '/'));
    await page.waitForFunction(() => Boolean(window.TeleVaultUI));
    // The namespace is created by the first module, before app.js finishes
    // booting. Wait until the initial IPC state has been rendered before
    // clicking navigation controls, otherwise the click can be lost.
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('.screen')).some((el) => !el.classList.contains('hidden')),
      undefined,
      { timeout: 15000 },
    );

    if (screen.viaProfile) {
      await page.evaluate(() => {
        document.querySelector('[data-profile-trigger]')?.click();
        document.querySelector('[data-profile-action="options"]')?.click();
      });
      await page.waitForTimeout(600);
    } else if (screen.nav) {
      await page.evaluate((nav) => {
        const btn = document.querySelector(`.nav[data-tela="${nav}"]`);
        if (btn) btn.click();
      }, screen.nav);
      // Let the view's async load settle before capturing.
      await page.waitForTimeout(600);
    }

    const visible = await page.evaluate((id) => {
      const el = document.getElementById(id);
      return Boolean(el && !el.classList.contains('hidden'));
    }, screen.id);

    const file = path.join(OUT_DIR, `${screen.name}.png`);
    await page.screenshot({ path: file, fullPage: true });

    // Geometry of the blocks a comparison cares about, measured from the DOM.
    const geometry = await page.evaluate((id) => {
      const root = document.getElementById(id);
      if (!root) return null;
      const box = (sel) => {
        const el = root.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
      };
      return { hero: box('#driveHero, .drive-card, #cardLoginFlow, .card'), kpi: box('.grid-layout'), screen: box('#' + id), sidebar: (() => {
        const sb = document.querySelector('.sidebar');
        if (!sb) return null;
        const r = sb.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
      })() };
    }, screen.id);

    manifest.push({ screen: screen.id, name: screen.name, visible, file: path.basename(file), geometry });
    console.log(`${visible ? 'OK  ' : 'HIDE'} ${screen.name}`);
  }

  await browser.close();
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const hidden = manifest.filter((m) => !m.visible);
  console.log(`\n${manifest.length} telas capturadas em ${OUT_DIR}`);
  if (hidden.length) {
    console.log(`AVISO: ${hidden.length} tela(s) não ficaram visíveis: ${hidden.map((h) => h.name).join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Falha na captura visual:', err);
  process.exit(2);
});
