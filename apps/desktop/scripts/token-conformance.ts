#!/usr/bin/env node
/// <reference lib="dom" />
'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const { chromium } = require('playwright') as typeof import('playwright');

type TokenMap = Record<string, string>;
type TokenFailure = { token: string; expected: string; actual: string; source: string };

const DESKTOP = path.resolve(__dirname, '..');
const PROTOTYPES_DIR = path.join(DESKTOP, 'prototypes');
const RENDERER_DIR = path.join(DESKTOP, 'renderer');
const OUTPUT_DIR = path.join(DESKTOP, '.visual');
const SCREEN_NAMES = [
  'entrar-no-telegram', 'unidade-montada', 'desbloquear-cofre',
  'arquivos-no-drive', 'transferencias', 'sincronizar', 'opcoes',
  'registro', 'auditoria',
];

function extractRootTokens(source: string): TokenMap {
  const block = source.match(/:root\s*\{([^}]*)\}/s);
  if (!block) return {};
  const tokens: TokenMap = {};
  for (const match of block[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

async function main(): Promise<void> {
  const referenceMaps: Array<{ screen: string; tokens: TokenMap }> = [];
  for (const screen of SCREEN_NAMES) {
    const htmlPath = path.join(PROTOTYPES_DIR, screen, 'index.html');
    if (!fs.existsSync(htmlPath)) throw new Error(`Protótipo ausente: ${screen}`);
    const tokens = extractRootTokens(fs.readFileSync(htmlPath, 'utf8'));
    if (Object.keys(tokens).length === 0) throw new Error(`Nenhum token :root encontrado em ${screen}`);
    referenceMaps.push({ screen, tokens });
  }

  const canonical = referenceMaps[0].tokens;
  const keys = Object.keys(canonical).sort();
  const failures: TokenFailure[] = [];

  for (const reference of referenceMaps.slice(1)) {
    for (const token of keys) {
      const actual = reference.tokens[token];
      if (actual === undefined || normalize(actual) !== normalize(canonical[token])) {
        failures.push({
          token,
          expected: canonical[token],
          actual: actual ?? '(ausente)',
          source: reference.screen,
        });
      }
    }
  }

  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
  let computed: Record<string, string> = {};
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1024 } });
    await page.goto('file://' + path.join(RENDERER_DIR, 'index.html').replace(/\\/g, '/'), { waitUntil: 'load' });
    computed = await page.evaluate((tokenNames: string[]) => {
      const styles = getComputedStyle(document.documentElement);
      return Object.fromEntries(tokenNames.map((name) => [name, styles.getPropertyValue(name).trim()]));
    }, keys);
  } finally {
    await browser.close();
  }

  for (const token of keys) {
    const actual = computed[token] ?? '';
    if (!actual || normalize(actual) !== normalize(canonical[token])) {
      failures.push({
        token,
        expected: canonical[token],
        actual: actual || '(ausente no estilo computado)',
        source: 'renderer/style.css',
      });
    }
  }

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const report = {
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    total: keys.length * referenceMaps.length,
    failed: failures.length,
    failures,
    referenceVerified: true,
    referenceType: 'local-prototype-html-render',
    referenceScreens: referenceMaps.length,
    officialStitchPng: false,
    baselineVerified: false,
    generatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(OUTPUT_DIR, 'tokens.json'), JSON.stringify(report, null, 2) + '\n');

  console.log('=== CONFORMIDADE DE TOKENS — PROTÓTIPOS LOCAIS ===');
  console.log(`Telas de referência: ${referenceMaps.length}/${SCREEN_NAMES.length}`);
  console.log(`Tokens compartilhados: ${keys.length}`);
  console.log(`Conformes: ${keys.length * referenceMaps.length - failures.length}/${keys.length * referenceMaps.length}`);
  for (const failure of failures) {
    console.log(`DIVERGE ${failure.token}: ${failure.actual} (esperado ${failure.expected}; origem: ${failure.source})`);
  }
  console.log('Referência: HTML local dos protótipos; PNG oficial do Stitch: não utilizado.');
  console.log(`Veredito: ${failures.length ? 'FAIL' : 'PASS'}`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('Falha na conformidade de tokens:', error instanceof Error ? error.message : String(error));
  process.exit(2);
});

export {};
