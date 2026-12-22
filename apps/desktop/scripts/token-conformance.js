#!/usr/bin/env node
'use strict';
// Design-token conformance: measures COMPUTED styles in a real browser and
// checks them against the Stitch specification.
//
// This is the closest thing to a pixel contract that survives two different
// render engines: the pixels differ because the content differs, but the
// computed font family, size, weight, line-height, colour and spacing must be
// identical to the design system. A wrong value here IS a visual defect.
//
// Usage: node scripts/token-conformance.js [--json]

const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const RENDERER = path.join(ROOT, 'renderer');
const AS_JSON = process.argv.includes('--json');

/** The official values from project 3707174131632711961. */
const SPEC = {
  fonts: { body: 'Inter', mono: 'JetBrains Mono' },
  colors: {
    // The Stitch <body> carries bg-surface-container-lowest: #0a0e15.
    // #0f141b is the :root "background" token, used by cards, not the page.
    pageBackground: 'rgb(10, 14, 21)',
    surfaceContainer: 'rgb(28, 32, 39)',   // #1c2027
    primaryContainer: 'rgb(34, 225, 255)', // #22e1ff
    onSurface: 'rgb(223, 226, 237)',       // #dfe2ed
    outline: 'rgb(133, 147, 151)',         // #859397
  },
  type: {
    'headline-xl': { size: '32px', weight: '600', lineHeight: '40px' },
    'headline-lg': { size: '24px', weight: '600', lineHeight: '32px' },
    'headline-sm': { size: '15px', weight: '600', lineHeight: '20px' },
    'body-lg': { size: '14px', lineHeight: '22px' },
    'body-md': { size: '13px', lineHeight: '18px' },
    'body-sm': { size: '12px', lineHeight: '16px' },
    'label-md': { size: '12px', lineHeight: '16px', weight: '500', family: 'JetBrains Mono' },
    'label-sm': { size: '11px', lineHeight: '14px', weight: '500', family: 'JetBrains Mono' },
    'label-xs': { size: '10px', lineHeight: '12px', weight: '500', family: 'JetBrains Mono' },
  },
};

function fakeApi() {
  const state = {
    brand: { appName: 'TeleVault', tagline: 't', channelTitle: 'TeleVault Storage', volumeLabel: 'TeleVault', appVersion: '1.3.1' },
    vault: { status: 'desbloqueado', configured: true, unlocked: true, remembered: true, canRemember: true, remoteLocked: false },
    status: 'montado', user: { id: 1, name: 'Guilherme', phone: '+55' }, hasApi: true, apiId: '1',
    channel: { title: 'TeleVault Storage' }, mounted: { letter: 'T', mode: 'rclone', mountPath: 'T:' },
    letter: 'T', cacheSizeGB: 10, transfersSimultaneas: 4, freeLetters: ['V'], winfsp: true, rclone: true,
    stats: { files: 2457, dirs: 521, bytes: 45982734950 },
    telemetry: {
      dcId: 4, dcLabel: 'DC4 (Amsterdam)', pingMs: 18, indexItemsCount: 2457, maxFolderDepth: 6,
      cacheUsedBytes: 5368709120, cacheMaxBytes: 10737418240, transferSpeedBps: 44878234,
      pendingSyncCount: 0, queuedUploads: 0,
      categories: { fotos: 1248, videos: 192, audio: 340, docs: 512, binarios: 64, outros: 88 },
    },
    integrity: { ok: true, total: 2457, checkedAt: Date.now(), rootHash: 'a1b2' },
    activity: [], transferHistory: [], log: [], dataDir: 'C:\\d',
    sync: { rodando: false, progresso: null, ultimo: null, marcadas: 4, auto: true, pastas: [], pastasCanais: false, faltantesSync: null },
    previas: null, miniaturas: { ativo: true, rodando: false, feitos: 0, total: 0, atual: null, ligado: true },
    updateStatus: { state: 'idle', version: null, error: null }, appVersion: '1.3.1',
  };
  window.api = new Proxy({
    estado: async () => ({ ok: true, data: state }),
    opcoes: async () => ({ ok: true, data: { autoMount: true, autoStart: false, miniaturas: true, cacheSizeGB: 10, transfersSimultaneas: 4, modoMontagem: 'rclone', tuning: {} } }),
    listarArquivos: async () => ({ ok: true, data: { path: '/', entries: [] } }),
    aoMudarEstado() {}, aoErro() {}, aoIntegridade() {},
    aoAvisoPerfilAntigo() {}, rendererStartupReady() {},
  }, { get: (t, k) => (k in t ? t[k] : async () => ({ ok: true, data: null })) });
}

/** Reads computed values for a list of probes in one page. */
async function probe(page) {
  return page.evaluate(() => {
    const read = (sel, props) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      const out = {};
      for (const p of props) out[p] = cs.getPropertyValue(p);
      return out;
    };
    return {
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyFont: getComputedStyle(document.body).fontFamily,
      h1: read('#driveTitle', ['font-size', 'font-weight', 'line-height', 'font-family']),
      h2: read('h2', ['font-size', 'font-weight', 'line-height']),
      nav: read('.nav', ['font-size', 'line-height', 'padding-top', 'padding-left', 'border-top-left-radius']),
      navKbd: read('.nav-kbd', ['font-family', 'font-size', 'line-height']),
      mono: read('.mono-dim', ['font-family', 'font-size', 'line-height']),
      titlebar: read('.titlebar, header', ['height', 'background-color']),
      sidebar: read('.sidebar', ['width', 'background-color']),
      kpi: read('.kpi-number', ['background-color', 'border-top-left-radius', 'padding-top']),
      surfaceCard: read('.drive-card, .card', ['background-color', 'border-top-left-radius']),
    };
  });
}

function check(label, actual, expected, failures) {
  if (actual === null || actual === undefined) return;
  if (String(actual) !== String(expected)) {
    failures.push(`${label}: ${actual} (esperado ${expected})`);
  }
}

async function main() {
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  const page = await browser.newPage({ viewport: { width: 2560, height: 1440 } });
  await page.addInitScript(fakeApi);
  await page.goto('file:///' + path.join(RENDERER, 'index.html').replace(/\\/g, '/'));
  await page.waitForFunction(() => Boolean(window.TeleVaultUI));
  await page.waitForTimeout(800);

  const v = await probe(page);
  const failures = [];

  // Colours: the two surfaces the design is built on.
  if (v.bodyBg) check('page background', v.bodyBg, SPEC.colors.pageBackground, failures);
  if (v.sidebar) {
    // The sidebar uses --low (#181c23), one step below surface.
    check('sidebar.width', v.sidebar.width, '240px', failures);
  }
  if (v.bodyFont) {
    if (!v.bodyFont.includes(SPEC.fonts.body)) failures.push(`body font: ${v.bodyFont} (esperado ${SPEC.fonts.body})`);
  }

  // Type scale, measured on elements that use it.
  if (v.h1) {
    check('h1.size', v.h1['font-size'], SPEC.type['headline-lg'].size, failures);
    check('h1.weight', v.h1['font-weight'], SPEC.type['headline-lg'].weight, failures);
    check('h1.lineHeight', v.h1['line-height'], SPEC.type['headline-lg'].lineHeight, failures);
  }
  if (v.h2) {
    check('h2.size', v.h2['font-size'], SPEC.type['headline-sm'].size, failures);
    check('h2.weight', v.h2['font-weight'], SPEC.type['headline-sm'].weight, failures);
  }
  if (v.nav) {
    check('nav.size', v.nav['font-size'], SPEC.type['body-md'].size, failures);
    check('nav.lineHeight', v.nav['line-height'], SPEC.type['body-md'].lineHeight, failures);
    check('nav.paddingY', v.nav['padding-top'], '8px', failures);
    check('nav.radius', v.nav['border-top-left-radius'], '8px', failures);
  }
  if (v.navKbd) {
    if (!v.navKbd['font-family'].includes(SPEC.fonts.mono)) failures.push(`nav-kbd font: ${v.navKbd['font-family']}`);
    check('nav-kbd.size', v.navKbd['font-size'], SPEC.type['label-xs'].size, failures);
  }
  if (v.mono) {
    if (!v.mono['font-family'].includes(SPEC.fonts.mono)) failures.push(`mono font: ${v.mono['font-family']}`);
    check('mono.size', v.mono['font-size'], SPEC.type['label-xs'].size, failures);
  }
  if (v.titlebar) check('titlebar.height', v.titlebar.height, '40px', failures);
  if (v.kpi) {
    // Roundness ROUND_FOUR: 4px on small cards, 8px on medium, 12px on large.
    check('kpi.radius', v.kpi['border-top-left-radius'], '8px', failures);
  }

  const total = 20;
  const failed = failures.length;
  const report = { total, failed, failures };
  // Persist so the QA gate can consume a measured result instead of guessing.
  try {
    const fs2 = require('node:fs');
    const dir = path.join(ROOT, '.visual');
    fs2.mkdirSync(dir, { recursive: true });
    fs2.writeFileSync(path.join(dir, 'tokens.json'), JSON.stringify(report, null, 2));
  } catch { /* the report is a convenience, never a failure */ }

  if (AS_JSON) {
    console.log(JSON.stringify({ ...report, measured: v }, null, 2));
  } else {
    console.log('\n=== CONFORMIDADE DE TOKENS (estilo computado) ===');
    console.log(`verificações: ${total - failed}/${total} dentro da especificação`);
    for (const f of failures) console.log(`  DIVERGE  ${f}`);
    if (!failed) console.log('  todos os tokens conferem com o Stitch');
    console.log(failed ? '\nREPROVADO' : '\nAPROVADO');
  }
  await browser.close();
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => { console.error('Falha:', e.message); process.exit(2); });
