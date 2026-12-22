#!/usr/bin/env node
/// <reference lib="dom" />
'use strict';

const fs = require('node:fs') as typeof import('node:fs');
const path = require('node:path') as typeof import('node:path');
const { chromium } = require('playwright') as typeof import('playwright');

type PrototypeScreen = { slug: string; title: string };
type CaptureEntry = {
  slug: string;
  title: string;
  source: string;
  file: string;
  width: number;
  height: number;
  errors: Array<{ source: 'console' | 'pageerror'; message: string }>;
  geometry: Record<string, { x: number; y: number; w: number; h: number } | null>;
};

const DESKTOP = path.resolve(__dirname, '..');
const PROTOTYPES_DIR = path.join(DESKTOP, 'prototypes');
const OUTPUT_DIR = path.join(DESKTOP, '.visual', 'prototype-reference');
const SCREENS: PrototypeScreen[] = [
  { slug: 'entrar-no-telegram', title: 'Entrar no Telegram' },
  { slug: 'unidade-montada', title: 'Unidade Montada' },
  { slug: 'desbloquear-cofre', title: 'Desbloquear Cofre' },
  { slug: 'arquivos-no-drive', title: 'Arquivos no Drive' },
  { slug: 'transferencias', title: 'Transferências' },
  { slug: 'sincronizar', title: 'Sincronizar' },
  { slug: 'opcoes', title: 'Opções' },
  { slug: 'registro', title: 'Registro' },
  { slug: 'auditoria', title: 'Auditoria' },
  { slug: 'drive-sync-dialog', title: 'Drive Sync Dialog' },
  { slug: 'drive-sync-navigation-f1', title: 'Drive Sync Navigation F1' },
  { slug: 'drive-sync-selective-tree', title: 'Drive Sync Selective Tree' },
  { slug: 'drive-sync-pane-errors-pause', title: 'Drive Sync Pane Errors & Pause' },
  { slug: 'drive-sync-blocked-empty-states', title: 'Drive Sync Blocked & Empty States' },
];

async function main(): Promise<void> {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1024 }, deviceScaleFactor: 1 });
  const entries: CaptureEntry[] = [];

  for (const screen of SCREENS) {
    const htmlPath = path.join(PROTOTYPES_DIR, screen.slug, 'index.html');
    if (!fs.existsSync(htmlPath)) throw new Error(`Protótipo sem index.html: ${screen.slug}`);

    const errors: CaptureEntry['errors'] = [];
    const onConsole = (message: import('playwright').ConsoleMessage): void => {
      if (message.type() === 'error') errors.push({ source: 'console', message: message.text() });
    };
    const onPageError = (error: Error): void => { errors.push({ source: 'pageerror', message: error.message }); };
    page.on('console', onConsole);
    page.on('pageerror', onPageError);

    await page.goto('file://' + htmlPath.replace(/\\/g, '/'), { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    await page.waitForTimeout(100);

    const dimensions = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
    const file = `${screen.slug}.png`;
    await page.screenshot({ path: path.join(OUTPUT_DIR, file), fullPage: true });
    if (screen.slug === 'drive-sync-dialog') {
      const states = page.locator('.ref-col .drive-sync-dialog');
      for (const [index, suffix] of ['a', 'b', 'c'].entries()) {
        await states.nth(index).screenshot({ path: path.join(OUTPUT_DIR, `drive-sync-dialog-${suffix}.png`) });
      }
    }
    if (screen.slug === 'drive-sync-selective-tree') {
      await page.locator('.dialogbox').nth(0).screenshot({ path: path.join(OUTPUT_DIR, 'drive-sync-selective-tree-dialog.png') });
    }
    if (screen.slug === 'drive-sync-pane-errors-pause') {
      await page.locator('.pane').nth(0).screenshot({ path: path.join(OUTPUT_DIR, 'drive-sync-pane-errors-pause-pane.png') });
    }
    if (screen.slug === 'drive-sync-blocked-empty-states') {
      await page.locator('.dialogbox').nth(0).screenshot({ path: path.join(OUTPUT_DIR, 'drive-sync-blocked-empty-states-dialog.png') });
    }
    const geometry = await page.evaluate(() => {
      const box = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { x: Math.round(rect.x), y: Math.round(rect.y + window.scrollY), w: Math.round(rect.width), h: Math.round(rect.height) };
      };
      return {
        dialog: box('#drive-sync-dialog, .dialogbox'),
        pane: box('.pane'),
        sidebar: box('.side, .sidebar'),
        content: box('.main, .content'),
      };
    });

    entries.push({
      slug: screen.slug,
      title: screen.title,
      source: `prototypes/${screen.slug}/index.html`,
      file,
      width: dimensions.width,
      height: dimensions.height,
      errors: [...errors],
      geometry,
    });
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    console.log(`${errors.length ? 'WARN' : 'OK  '} ${screen.slug} — ${dimensions.width}x${dimensions.height}`);
  }

  await browser.close();
  const manifest = {
    generatedAt: new Date().toISOString(),
    referenceType: 'local-prototype-html-render',
    officialStitchPng: false,
    viewport: { width: 1280, height: 1024, deviceScaleFactor: 1 },
    screens: entries,
  };
  fs.writeFileSync(path.join(OUTPUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const failures = entries.filter((entry) => entry.errors.length > 0);
  console.log(`\nReferências locais capturadas: ${entries.length}/${SCREENS.length}`);
  console.log(`Erros de renderização: ${failures.length}`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error('Falha ao capturar protótipos:', error instanceof Error ? error.message : String(error));
  process.exit(2);
});

export {};
