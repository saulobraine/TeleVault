/// <reference types="node" />
'use strict';

const test = require('node:test') as typeof import('node:test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const fs = require('node:fs') as typeof import('node:fs');
const os = require('node:os') as typeof import('node:os');
const path = require('node:path') as typeof import('node:path');
const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
type PngImage = { width: number; height: number; data: Buffer };
type PngConstructor = { new(options: { width: number; height: number }): PngImage; sync: { write(image: PngImage): Buffer } };
const { PNG } = require('pngjs') as { PNG: PngConstructor };

const DESKTOP = path.resolve(__dirname, '..', '..');
const PARITY_SCRIPT = path.join(DESKTOP, 'scripts', 'visual-compare.js');
const QA_SCRIPT = path.join(DESKTOP, 'scripts', 'qa-gate.js');
const REQUIRED: Array<[string, string]> = [
  ['unidade-montada.png', 'Unidade Montada'],
  ['entrar-no-telegram.png', 'Entrar no Telegram'],
  ['sincronizar.png', 'Sincronizar'],
  ['registro.png', 'Registro'],
  ['auditoria.png', 'Auditoria'],
  ['transferencias.png', 'Transferências'],
  ['arquivos-no-drive.png', 'Arquivos no Drive'],
  ['desbloquear-cofre.png', 'Desbloquear Cofre'],
  ['opcoes.png', 'Opções'],
  ['drive-sync-dialog.png', 'Drive Sync Dialog'],
  ['drive-sync-navigation-f1.png', 'Drive Sync Navigation F1'],
  ['drive-sync-selective-tree.png', 'Drive Sync Selective Tree'],
  ['drive-sync-pane-errors-pause.png', 'Drive Sync Pane Errors & Pause'],
  ['drive-sync-blocked-empty-states.png', 'Drive Sync Blocked & Empty States'],
];

const SPECIAL_REQUIRED = [
  'drive-sync-dialog-a.png',
  'drive-sync-dialog-b.png',
  'drive-sync-dialog-c.png',
  'drive-sync-selective-tree-dialog.png',
  'drive-sync-blocked-empty-states-dialog.png',
  'drive-sync-pane-errors-pause-pane.png',
];

function tempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePng(file: string, color: [number, number, number]): void {
  const png = new PNG({ width: 1280, height: 400 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = color[0];
    png.data[i + 1] = color[1];
    png.data[i + 2] = color[2];
    png.data[i + 3] = 255;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG.sync.write(png));
}

function runParity(root: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [PARITY_SCRIPT], {
    cwd: DESKTOP,
    env: { ...process.env, TELEVAULT_VISUAL_ROOT: root },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function report(root: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(root, '.visual', 'parity.json'), 'utf8'));
}

test('paridade bloqueia quando as capturas do app existem, mas as referências dos protótipos faltam', () => {
  const root = tempRoot('tv-parity-no-stitch-');
  try {
    for (const [file] of REQUIRED) writePng(path.join(root, '.visual', file), [24, 28, 35]);
    for (const file of SPECIAL_REQUIRED) writePng(path.join(root, '.visual', file), [24, 28, 35]);
    const result = runParity(root);
    assert.equal(result.status, 1, String(result.stdout || '') + String(result.stderr || ''));
    const r = report(root);
    assert.equal(r.status, 'BLOCKED');
    assert.equal(r.requiredScreensCompared, 0);
    assert.equal(r.requiredScreens, REQUIRED.length);
    assert.ok(r.missingPairs.length >= REQUIRED.length);
    assert.match(String(result.stderr || ''), /BLOQUEADO/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('paridade aprova somente quando todas as telas e regiões obrigatórias são comparadas', () => {
  const root = tempRoot('tv-parity-complete-');
  try {
    for (const [file] of REQUIRED) {
      writePng(path.join(root, '.visual', file), [24, 28, 35]);
      writePng(path.join(root, '.visual', 'prototype-reference', file), [24, 28, 35]);
    }
    for (const file of SPECIAL_REQUIRED) {
      writePng(path.join(root, '.visual', file), [24, 28, 35]);
      writePng(path.join(root, '.visual', 'prototype-reference', file), [24, 28, 35]);
    }
    const result = runParity(root);
    assert.equal(result.status, 0, String(result.stdout || '') + String(result.stderr || ''));
    const r = report(root);
    assert.equal(r.status, 'PASS');
    assert.equal(r.requiredScreensCompared, REQUIRED.length);
    assert.equal(r.requiredRegionsCompared, 38);
    assert.equal(r.missingPairs.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('paridade reprova divergência de cor mesmo com cobertura completa', () => {
  const root = tempRoot('tv-parity-drift-');
  try {
    for (const [file, name] of REQUIRED) {
      const appColor: [number, number, number] = name === 'Auditoria' ? [180, 180, 180] : [24, 28, 35];
      writePng(path.join(root, '.visual', file), appColor);
      writePng(path.join(root, '.visual', 'prototype-reference', file), [24, 28, 35]);
    }
    for (const file of SPECIAL_REQUIRED) {
      writePng(path.join(root, '.visual', file), [24, 28, 35]);
      writePng(path.join(root, '.visual', 'prototype-reference', file), [24, 28, 35]);
    }
    const result = runParity(root);
    assert.equal(result.status, 1, String(result.stdout || '') + String(result.stderr || ''));
    const r = report(root);
    assert.equal(r.status, 'FAIL');
    assert.equal(r.requiredScreensCompared, REQUIRED.length);
    assert.ok(r.failed > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QA gate reprova quando os relatórios de captura, tokens e paridade não existem', () => {
  const root = tempRoot('tv-qa-no-visual-');
  try {
    fs.cpSync(path.join(DESKTOP, 'renderer'), path.join(root, 'renderer'), { recursive: true });
    const result = spawnSync(process.execPath, [QA_SCRIPT], {
      cwd: DESKTOP,
      env: { ...process.env, TELEVAULT_QA_ROOT: root },
      encoding: 'utf8',
      timeout: 30_000,
    });
    const output = String(result.stdout || '') + String(result.stderr || '');
    assert.equal(result.status, 1, output);
    assert.match(output, /\[FAIL\] G11:/);
    assert.match(output, /\[FAIL\] G12:/);
    assert.match(output, /\[FAIL\] G17:/);
    assert.match(output, /\[FAIL\] G18:/);
    assert.match(output, /\[FAIL\] G19:/);
    assert.match(output, /\[FAIL\] G20:/);
    assert.match(output, /\[FAIL\] G21:/);
    assert.match(output, /\[FAIL\] G22:/);
    assert.match(output, /VEREDITO: REPROVADO/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('comparador substitui relatório PASS antigo por BLOCKED antes de falhar em PNG inválido', () => {
  const root = tempRoot('tv-parity-invalid-png-');
  try {
    for (const [file] of REQUIRED) {
      writePng(path.join(root, '.visual', file), [24, 28, 35]);
      writePng(path.join(root, '.visual', 'prototype-reference', file), [24, 28, 35]);
    }
    for (const file of SPECIAL_REQUIRED) {
      writePng(path.join(root, '.visual', file), [24, 28, 35]);
      writePng(path.join(root, '.visual', 'prototype-reference', file), [24, 28, 35]);
    }
    fs.writeFileSync(path.join(root, '.visual', 'prototype-reference', REQUIRED[0][0]), 'not a png');
    fs.writeFileSync(path.join(root, '.visual', 'parity.json'), JSON.stringify({ status: 'PASS' }));
    const result = runParity(root);
    assert.equal(result.status, 2);
    assert.equal(report(root).status, 'BLOCKED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QA rejeita relatório de paridade gerado antes da última alteração das referências', () => {
  const root = tempRoot('tv-qa-stale-parity-');
  try {
    fs.cpSync(path.join(DESKTOP, 'renderer'), path.join(root, 'renderer'), { recursive: true });
    fs.mkdirSync(path.join(root, '.visual'), { recursive: true });
    const manifest = Array.from({ length: 17 }, (_, i) => ({ name: 'screen-' + i, visible: true, errors: [] }));
    fs.writeFileSync(path.join(root, '.visual', 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(root, '.visual', 'prototype-validation.json'), JSON.stringify({ specificationStatus: { conflict: 0, unknown: 0, inferred: 0 }, findings: [] }));
    fs.writeFileSync(path.join(root, '.visual', 'tokens.json'), JSON.stringify({ total: 252, failed: 0, failures: [], referenceVerified: true, referenceType: 'local-prototype-html-render', referenceScreens: 9, officialStitchPng: false, baselineVerified: false }));
    const now = Date.now();
    fs.writeFileSync(path.join(root, '.visual', 'parity.json'), JSON.stringify({
      status: 'PASS', requiredScreens: 14, requiredScreensCompared: 14, requiredRegions: 38,
      requiredRegionsCompared: 38, failed: 0, missingPairs: [],
      generatedAt: new Date(now - 10000).toISOString(), latestInputMtimeMs: now - 5000,
    }));
    const result = spawnSync(process.execPath, [QA_SCRIPT], {
      cwd: DESKTOP, env: { ...process.env, TELEVAULT_QA_ROOT: root }, encoding: 'utf8', timeout: 30000,
    });
    const output = String(result.stdout || '') + String(result.stderr || '');
    assert.equal(result.status, 1, output);
    assert.match(output, /\[FAIL\] G18:/);
    assert.match(output, /\[PASS\] G17:/);
    assert.match(output, /\[PASS\] G12:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

export {};
