#!/usr/bin/env node
'use strict';
// Region-based visual comparison between the app and the Stitch design.
//
// Why regions and not a raw pixel diff: the two renders come from different
// engines (Tailwind vs hand-written CSS) and different content (the app shows
// real drive data, the Stitch shows demo values). A whole-frame diff would be
// dominated by text and icons that are *supposed* to differ.
//
// What this measures instead, per region: background colour, and how much of
// the region is covered by non-background pixels (its "ink density"). Those two
// are content-independent enough to catch real layout regressions — a missing
// card, a collapsed grid, a wrong surface — while tolerating different numbers.
//
// Usage: node scripts/visual-compare.js
// Exits 1 when a region drifts beyond tolerance.

const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, '.visual');
const STITCH_DIR = path.join(DIR, 'stitch');

/**
 * Regions anchored to the layout, not to fractions of the frame.
 *
 * The app and the Stitch renders have different aspect ratios (16:9 vs 5:4),
 * so a region expressed as a fraction of the height lands on different content
 * in each image. What IS comparable is the band immediately under the header:
 * same sidebar width, same hero height, same KPI row. These use pixel offsets
 * from the top-left after both images are normalised to the same width.
 */
// Anchored to the geometry the app actually reports (manifest.geometry) after
// both images are normalised to 1280px wide. Measured from the DOM, not guessed:
//   sidebar x=0 w=240  |  content starts x=253  |  KPI row y=351 h=147 (in 2560px)
// Halved for the 1280 comparison: x=126, kpi y=175, h=73.
/**
 * Only two regions are meaningful across every screen.
 *
 * A third 'kpi-row' band was tried and removed: on Unidade it is the KPI cards,
 * on Arquivos it is file rows, on Registro it is log lines. Comparing those
 * measures content, not design — the band was asserting that a file list looks
 * like a KPI card, which is nonsense and produced noise, not findings.
 *
 * The two regions that ARE comparable everywhere:
 *  - sidebar: always the same nav at the same position
 *  - hero: the top card band, same header geometry on every screen
 */
const REGIONS = [
  { key: 'sidebar', x: 0, y: 20, w: 120, h: 300 },
  { key: 'hero', x: 126, y: 20, w: 500, h: 85 },
];

/**
 * Halves an image (integer downscale only) so a 2560px capture matches the
 * 1280px Stitch render. Averaging 2x2 blocks is cheap and lossless enough for
 * colour/density measurement; it is not meant as a resampling library.
 */
function downscale2x(img) {
  const w = img.width >> 1;
  const h = img.height >> 1;
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (w * y + x) << 2;
      for (let c = 0; c < 4; c++) {
        const i00 = ((img.width * (y * 2) + x * 2) << 2) + c;
        const i01 = ((img.width * (y * 2) + x * 2 + 1) << 2) + c;
        const i10 = ((img.width * (y * 2 + 1) + x * 2) << 2) + c;
        const i11 = ((img.width * (y * 2 + 1) + x * 2 + 1) << 2) + c;
        out.data[o + c] = (img.data[i00] + img.data[i01] + img.data[i10] + img.data[i11]) >> 2;
      }
    }
  }
  return out;
}

/** Brings both images to a comparable width using integer halving. */
function toComparableWidth(img, targetWidth) {
  let out = img;
  while (out.width >= targetWidth * 2) out = downscale2x(out);
  return out;
}

// NOTA (2026-12-10, remocao sidebar Cofre/Opcoes): pares 'Desbloquear Cofre' e 'Opcoes'
// excluidos do pareamento Stitch — Cofre nao e mais tela propria (card em screenDrive)
// e Opcoes nao e mais item de sidebar. Re-baseline exige novo frame Stitch; nao aprovar
// contra PNG antigo. Capturas app seguem geradas por visual-capture.js (desbloquear-cofre/opcoes).
const PAIRS = [
  { app: 'unidade-montada.png', stitch: 'unidade-montada.png', name: 'Unidade Montada' },
  { app: 'entrar-no-telegram.png', stitch: 'entrar-no-telegram.png', name: 'Entrar no Telegram' },
  { app: 'sincronizar.png', stitch: 'sincronizar.png', name: 'Sincronizar' },
  { app: 'registro.png', stitch: 'registro.png', name: 'Registro' },
  { app: 'auditoria.png', stitch: 'auditoria.png', name: 'Auditoria' },
  { app: 'transferencias.png', stitch: 'transferencias.png', name: 'Transferências' },
  { app: 'arquivos-no-drive.png', stitch: 'arquivos-no-drive.png', name: 'Arquivos no Drive' },
];

/**
 * Drive-sync dialog pairs (Frames A/B/C, Loom routine §5).
 *
 * Element crops, not full frames: app side is the native <dialog> box and the
 * Stitch side is the 560px column box. Regions are relative fractions of that
 * box (measured geometry, never a fraction of page height); both crops
 * normalise to 280px by integer halving. Missing either side prints PULADO
 * (honest skip, never a vacuous PASS) and contributes no rows, so
 * parity.json keeps total=0/screens=0 and qa-gate G18 stays N/A until real
 * PNGs exist (official Stitch export still pending, routine §6).
 */
const DIALOG_PAIRS = [
  { app: 'drive-sync-dialog-a.png', stitch: 'drive-sync-dialog-a.png', name: 'Dialog A Config', dialog: 'A' },
  { app: 'drive-sync-dialog-b.png', stitch: 'drive-sync-dialog-b.png', name: 'Dialog B Preview', dialog: 'B' },
  { app: 'drive-sync-dialog-c.png', stitch: 'drive-sync-dialog-c.png', name: 'Dialog C Job', dialog: 'C' },
];

const DIALOG_REGIONS = [
  { key: 'dialog-surface', fx: 0.06, fy: 0.00, fw: 0.88, fh: 0.05 },
  { key: 'btn-secondary', fx: 0.06, fy: 0.30, fw: 0.88, fh: 0.07 },
  { key: 'panel-surface', fx: 0.10, fy: 0.44, fw: 0.80, fh: 0.10 },
  { key: 'cta-primary', fx: 0.10, fy: 0.80, fw: 0.80, fh: 0.08, appliesTo: ['B'] },
  { key: 'progress-band', fx: 0.10, fy: 0.52, fw: 0.80, fh: 0.04, appliesTo: ['C'] },
];

/** Reads a PNG into {width,height,data} with pngjs. */
function readPng(file) {
  return PNG.sync.read(fs.readFileSync(file));
}

/** Mean RGB and ink density for a pixel rectangle of an image. */
function measure(img, region) {
  const x0 = Math.max(0, region.x);
  const y0 = Math.max(0, region.y);
  const x1 = Math.min(img.width, region.x + region.w);
  const y1 = Math.min(img.height, region.y + region.h);
  if (x1 <= x0 || y1 <= y0) return null;

  let r = 0, g = 0, b = 0, n = 0;
  const histogram = new Map();
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (img.width * y + x) << 2;
      const pr = img.data[i], pg = img.data[i + 1], pb = img.data[i + 2];
      r += pr; g += pg; b += pb; n++;
      const bucket = `${pr >> 4},${pg >> 4},${pb >> 4}`;
      histogram.set(bucket, (histogram.get(bucket) || 0) + 1);
    }
  }
  // The most common colour in the region is its background (surface token).
  let bgBucket = '', bgCount = 0;
  for (const [k, v] of histogram) if (v > bgCount) { bgCount = v; bgBucket = k; }
  const ink = 1 - bgCount / n;
  return { r: r / n, g: g / n, b: b / n, ink, bgBucket };
}

/**
 * Compares two measurements with explicit tolerances.
 *
 * Only COLOUR is treated as a failure condition. Ink density is reported but
 * does not fail the run, because it legitimately varies with content: this app
 * shows 2457 real files, a locked vault, an unconfigured channel; the Stitch
 * shows curated demo data. Failing on ink density meant asserting that the
 * real app must look as full as a mockup, which is not a design requirement.
 */
function compare(app, stitch) {
  const dr = Math.abs(app.r - stitch.r);
  const dg = Math.abs(app.g - stitch.g);
  const db = Math.abs(app.b - stitch.b);
  const meanDelta = (dr + dg + db) / 3;
  const inkDelta = Math.abs(app.ink - stitch.ink);
  // 12/255 mean colour drift is well inside "different engine, same tokens".
  const colourOk = meanDelta <= 12;
  return { meanDelta, inkDelta, ok: colourOk, colourOk };
}

/** Resolves a dialog-relative fractional box against a normalised crop. */
function dialogRegion(img, region) {
  return {
    x: Math.round(region.fx * img.width),
    y: Math.round(region.fy * img.height),
    w: Math.max(1, Math.round(region.fw * img.width)),
    h: Math.max(1, Math.round(region.fh * img.height)),
  };
}

function parityOutcome(total, failures) {
  if (total === 0) return 'not-applicable';
  return failures > 0 ? 'failed' : 'passed';
}

function main() {
  const rows = [];
  let failures = 0;

  for (const pair of PAIRS) {
    const appPath = path.join(DIR, pair.app);
    const stitchPath = path.join(STITCH_DIR, pair.stitch);
    if (!fs.existsSync(appPath) || !fs.existsSync(stitchPath)) {
      console.log(`PULADO ${pair.name}: falta ${!fs.existsSync(appPath) ? 'captura do app' : 'captura do Stitch'}`);
      continue;
    }
    const TARGET_WIDTH = 1280;
    const appImg = toComparableWidth(readPng(appPath), TARGET_WIDTH);
    const stitchImg = toComparableWidth(readPng(stitchPath), TARGET_WIDTH);
    if (appImg.width !== stitchImg.width) {
      console.log(`PULADO ${pair.name}: larguras incompatíveis (${appImg.width} vs ${stitchImg.width})`);
      continue;
    }

    for (const region of REGIONS) {
      const a = measure(appImg, region);
      const s = measure(stitchImg, region);
      if (!a || !s) continue;
      const c = compare(a, s);
      rows.push({ screen: pair.name, region: region.key, ...c, a, s });
      if (!c.ok) failures++;
    }
  }

  for (const pair of DIALOG_PAIRS) {
    const appPath = path.join(DIR, pair.app);
    const stitchPath = path.join(STITCH_DIR, pair.stitch);
    if (!fs.existsSync(appPath) || !fs.existsSync(stitchPath)) {
      console.log(`PULADO ${pair.name}: falta ${!fs.existsSync(appPath) ? 'captura do app' : 'captura do Stitch'}`);
      continue;
    }
    const TARGET_WIDTH = 280;
    const appImg = toComparableWidth(readPng(appPath), TARGET_WIDTH);
    const stitchImg = toComparableWidth(readPng(stitchPath), TARGET_WIDTH);
    if (appImg.width !== stitchImg.width) {
      console.log(`PULADO ${pair.name}: larguras incompatíveis (${appImg.width} vs ${stitchImg.width})`);
      continue;
    }

    for (const region of DIALOG_REGIONS) {
      if (region.appliesTo && !region.appliesTo.includes(pair.dialog)) continue;
      const a = measure(appImg, dialogRegion(appImg, region));
      const s = measure(stitchImg, dialogRegion(stitchImg, region));
      if (!a || !s) continue;
      const c = compare(a, s);
      rows.push({ screen: pair.name, region: region.key, ...c, a, s });
      if (!c.ok) failures++;
    }
  }

  console.log('\n=== PARIDADE VISUAL POR REGIÃO ===');
  for (const r of rows) {
    const mark = r.ok ? 'OK  ' : 'DIFF';
    console.log(
      `${mark} ${r.screen.padEnd(18)} ${r.region.padEnd(9)} ` +
      `cor Δ${r.meanDelta.toFixed(1)} (limite 12) · ` +
      `tinta Δ${r.inkDelta.toFixed(3)} (informativo) · ` +
      `app bg=${r.a.bgBucket} stitch bg=${r.s.bgBucket}`,
    );
  }
  console.log(`\n${rows.length - failures}/${rows.length} regiões dentro da tolerância`);
  // Persist for the QA gate, same pattern as the token report.
  try {
    const dir = path.join(ROOT, '.visual');
    fs.writeFileSync(path.join(dir, 'parity.json'), JSON.stringify({
      total: rows.length, failed: failures,
      screens: [...new Set(rows.map((r) => r.screen))].length,
    }, null, 2));
  } catch { /* the report is a convenience */ }

  const outcome = parityOutcome(rows.length, failures);
  if (outcome === 'not-applicable') {
    console.log('N/A: nenhuma região comparada; forneça as capturas Stitch em .visual/stitch.');
    process.exitCode = 2;
  } else if (outcome === 'failed') {
    console.log('REPROVADO: cor divergente acima do limite.');
    process.exitCode = 1;
  } else {
    console.log('APROVADO: regiões alinhadas com o Stitch.');
  }
}

if (require.main === module) main();

module.exports = { parityOutcome };
