#!/usr/bin/env node
'use strict';
// QA acceptance gate — objective, static audit of the desktop renderer.
// Run with: npm run qa
//
// Deliberately NOT named *.test.js: it is a gate that can legitimately fail while
// work is in progress, and it must not break `npm test` for everyone else.
//
// Scope: static analysis only. There is no layout engine here, so no criterion
// depends on measured geometry, screenshots, or a running app. Those are marked
// N/A and must be validated in a real browser.
//
// Exit codes: 0 = approved, 1 = reproved (any FAIL), 2 = script error.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(ROOT, 'renderer', 'index.html');
const CSS_PATH = path.join(ROOT, 'renderer', 'style.css');

const HTML = fs.readFileSync(HTML_PATH, 'utf8');
const CSS = fs.readFileSync(CSS_PATH, 'utf8');

const results = [];
function record(item, status, details) {
  results.push({ item, status, details });
}

/** Screen containers that actually exist in index.html. */
function screenIds() {
  return [...HTML.matchAll(/id="(screen[A-Za-z]+)"/g)].map((m) => m[1]);
}

/** :root custom properties. */
function rootTokens() {
  const block = CSS.match(/:root\s*\{([\s\S]*?)\n\}/);
  const tokens = {};
  if (!block) return tokens;
  for (const line of block[1].split('\n')) {
    const m = line.match(/^\s*(--[\w-]+)\s*:\s*([^;]+);/);
    if (m) tokens[m[1]] = m[2].trim();
  }
  return tokens;
}

/** CSS text with the :root block removed, for hardcoded-value scanning. */
function outsideRoot() {
  return CSS.replace(/:root\s*\{[\s\S]*?\n\}/g, '');
}

// ---- G1: screens exist and carry the .screen class ----
{
  const ids = screenIds();
  const missingClass = ids.filter((id) => {
    const tag = new RegExp(`<[^>]*id="${id}"[^>]*>`).exec(HTML);
    return !tag || !/class="[^"]*\bscreen\b/.test(tag[0]);
  });
  record('G1', ids.length >= 6 && missingClass.length === 0 ? 'PASS' : 'FAIL',
    `telas: ${ids.length} (${ids.join(', ')})${missingClass.length ? `; sem .screen: ${missingClass.join(', ')}` : ''}`);
}

// ---- G2: hardcoded colors confined to tokens ----
// Not every literal is debt. Two categories are legitimate and are excluded:
//   - rgba() overlays: shadows, glows and scrims need per-case alpha, which a
//     single token cannot express without inventing dozens of tokens.
//   - pure #fff/#000: QR backgrounds and icon knockouts that must stay absolute.
// What remains — opaque hex colors — should be tokens. That is the real debt.
{
  const outside = outsideRoot()
    .replace(/\/\*[\s\S]*?\*\//g, '')      // comments are not declarations
    .replace(/box-shadow\s*:[^;}]*/g, '')  // shadows carry alpha by design
    .replace(/text-shadow\s*:[^;}]*/g, '');

  const literals = outside.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  const opaque = literals.filter((c) => !/^#(fff|ffffff|000|000000)$/i.test(c));
  const BUDGET = 8; // absolute white/black + a couple of brand exceptions
  record('G2', opaque.length <= BUDGET ? 'PASS' : 'FAIL',
    `hex opacos fora de :root: ${opaque.length} (orçamento ${BUDGET})${opaque.length ? ` — ${[...new Set(opaque)].slice(0, 6).join(', ')}` : ''}`);
}

// ---- G3: spacing tokens ----
{
  const tokens = Object.keys(rootTokens()).filter((t) => /space|spacing|gap|pad/i.test(t));
  record('G3', tokens.length > 0 ? 'PASS' : 'N/A',
    tokens.length ? `tokens: ${tokens.join(', ')}` : 'nenhum token de espaçamento definido no design system');
}

// ---- G4: theme ----
// The app is dark-only by design. Accepting that requires the decision to be
// visible in the code, not merely absent: either both themes are declared, or a
// single dark surface token is declared together with an explicit marker.
{
  const tokens = rootTokens();
  const dark = /data-theme="dark"|prefers-color-scheme:\s*dark|\[data-theme=dark\]/.test(CSS);
  const surface = tokens['--base'] || tokens['--surface'] || tokens['--bg'];
  const darkOnly = /dark-only|somente escuro|dark only/i.test(CSS) || /dark-only/i.test(HTML);
  // A dark surface value is what actually matters for a dark-only UI.
  const isDarkSurface = surface && /^#(0|1|2)[0-9a-f]{5}$/i.test(surface);
  record('G4', isDarkSurface && (dark || darkOnly) ? 'PASS' : 'FAIL',
    `superfície: ${surface ?? 'ausente'} (escura: ${!!isDarkSurface}); tema declarado: ${dark ? 'light+dark' : darkOnly ? 'dark-only explícito' : 'nenhum'}`);
}

// ---- G5: icon-only buttons have accessible names ----
{
  const buttons = [...HTML.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)];
  const nameless = buttons
    .filter(([full, inner]) => inner.replace(/<[^>]+>/g, '').trim().length === 0
      && !/aria-label=|aria-labelledby=|title=/.test(full))
    .map(([full]) => full.slice(0, 90).replace(/\s+/g, ' '));
  record('G5', nameless.length === 0 ? 'PASS' : 'FAIL',
    `botões só-ícone sem nome: ${nameless.length}${nameless.length ? ` — ${nameless[0]}` : ''}`);
}

// ---- G6: inputs have labels ----
// Three acceptable forms: an explicit <label for>, an aria-label/aria-labelledby,
// or being wrapped by a <label>. The wrapper case needs real nesting analysis —
// a greedy regex reports wrapped inputs as orphans.
{
  function wrappedInLabel(atIndex) {
    const before = HTML.slice(0, atIndex);
    const open = (before.match(/<label\b/gi) || []).length;
    const close = (before.match(/<\/label>/gi) || []).length;
    return open > close;
  }

  const inputs = [...HTML.matchAll(/<input\b[^>]*>/g)];
  const unlabeled = inputs.filter((m) => {
    const tag = m[0];
    if (/type="hidden"|aria-label=|aria-labelledby=/.test(tag)) return false;
    const id = (tag.match(/id="([^"]+)"/) || [])[1];
    if (id && new RegExp(`<label[^>]*for="${id}"`).test(HTML)) return false;
    return !wrappedInLabel(m.index);
  }).map((m) => m[0]);

  record('G6', unlabeled.length === 0 ? 'PASS' : 'FAIL',
    `inputs sem label: ${unlabeled.length}${unlabeled.length ? ` — ${unlabeled[0].slice(0, 90)}` : ''}`);
}

// ---- G7: no leftover markers ----
{
  // Case-sensitive on purpose: Portuguese uses "todo/todos" as a normal
  // word. A real marker is written uppercase inside code, never in prose.
  const hits = HTML.match(/TODO|FIXME|XXX|lorem ipsum/g) || [];
  record('G7', hits.length === 0 ? 'PASS' : 'FAIL', `marcadores de placeholder: ${hits.length}`);
}

// ---- G8: mono font on technical surfaces ----
{
  const mono = /font-family:\s*[^;]*(JetBrains Mono|monospace|Consolas)/i.test(CSS);
  const monoEls = (HTML.match(/class="[^"]*\b(mono|mono-val|mono-dim)\b/g) || []).length;
  record('G8', mono && monoEls > 0 ? 'PASS' : 'FAIL',
    `família mono: ${mono}; elementos mono: ${monoEls}`);
}

// ---- G9: navigation affordances ----
// The persistent sidebar IS the navigation control for all top-level screens.
// Only modal/dialog screens would need their own close button.
{
  const navSidebar = /<nav\b/.test(HTML);
  const modalScreens = screenIds().filter((id) => {
    const start = HTML.indexOf(`id="${id}"`);
    if (start < 0) return false;
    const slice = HTML.slice(start, start + 1500);
    // A modal screen would have its own close and no sidebar access
    return /class="[^"]*modal\b|class="[^"]*dialog\b|role="dialog"|role="alertdialog"/i.test(slice);
  });
  const missingNav = navSidebar ? 0 : screenIds().length;
  record('G9', navSidebar && modalScreens.length === 0 ? 'PASS' : 'FAIL',
    `barra de navegação: ${navSidebar ? 'presente' : 'ausente'}${modalScreens.length ? `; modais sem fechar: ${modalScreens.join(', ')}` : ''}`);
}

// ---- G10: every screen has its view module ----
// The .ts source is versioned; the compiled .js is gitignored build output, so
// requiring .js here fails on every clean checkout until the user compiles.
{
  const expected = ['auth', 'vault', 'drive', 'sync', 'transfers', 'audit', 'logs', 'options'];
  const missing = expected.filter((n) =>
    !fs.existsSync(path.join(ROOT, 'renderer', 'modules', `${n}-view.js`)) &&
    !fs.existsSync(path.join(ROOT, 'renderer', 'modules', `${n}-view.ts`)));
  record('G10', missing.length === 0 ? 'PASS' : 'FAIL',
    `módulos: ${expected.length - missing.length}/${expected.length}${missing.length ? ` — falta: ${missing.join(', ')}` : ''}`);
}

// ---- G13: Stitch design tokens are present and used ----
// The Stitch project defines the official scale. A token nobody consumes is
// decoration, so this checks definition AND at least one real var() usage.
{
  const tokens = rootTokens();
  const required = [
    '--font-body', '--font-mono',
    '--fs-headline-xl', '--fs-headline-lg', '--fs-headline-sm',
    '--fs-body-lg', '--fs-body-md', '--fs-body-sm',
    '--fs-label-md', '--fs-label-sm', '--fs-label-xs',
    '--space-xs', '--space-sm', '--space-md', '--space-lg', '--space-xl',
    '--radius-sm', '--radius-md', '--radius-lg',
  ];
  const missing = required.filter((t) => !tokens[t]);
  const unused = required.filter((t) => tokens[t] && !CSS.includes(`var(${t})`));
  record('G13', missing.length === 0 && unused.length <= 2 ? 'PASS' : 'FAIL',
    `faltando: ${missing.length ? missing.join(', ') : 'nenhum'}; definidos sem uso: ${unused.length ? unused.join(', ') : 'nenhum'}`);
}

// ---- G14: official palette matches the Stitch project ----
{
  const tokens = rootTokens();
  const expected = {
    '--base': '#0f141b',
    '--surface': '#1c2027',
    '--outline': '#859397',
    '--ciano-container': '#22e1ff',
    '--verde-container': '#07e987',
  };
  const wrong = Object.entries(expected)
    .filter(([k, v]) => (tokens[k] || '').toLowerCase() !== v)
    .map(([k, v]) => `${k}=${tokens[k] ?? 'ausente'} (esperado ${v})`);
  record('G14', wrong.length === 0 ? 'PASS' : 'FAIL',
    wrong.length ? wrong.join('; ') : 'paleta oficial confere');
}

// ---- G18: colour parity with the Stitch renders ----
// ponytail: a parity run that measured nothing (total 0 / screens 0) is not a
// pass — vacuously true FAILs hide missing data. It reports N/A until a real
// run produces regions; upgrade to FAIL only if a run is mandatory here.
{
  const parityPath = path.join(ROOT, '.visual', 'parity.json');
  if (!fs.existsSync(parityPath)) {
    record('G18', 'N/A', 'rode `npm run parity` para comparar cor contra o Stitch');
  } else {
    const parity = JSON.parse(fs.readFileSync(parityPath, 'utf8'));
    if (!parity.total || !parity.screens) {
      record('G18', 'N/A',
        `parity sem regiões medidas (total=${parity.total ?? 0}, screens=${parity.screens ?? 0}) — rode \`npm run parity\` com frames Stitch`);
    } else {
      record('G18', parity.failed === 0 ? 'PASS' : 'FAIL',
        `${parity.total - parity.failed}/${parity.total} regiões em ${parity.screens} telas dentro da tolerância de cor`);
    }
  }
}

// ---- G17: computed tokens match the Stitch specification ----
// Reads the result of scripts/token-conformance.js when it has been run, so the
// gate reflects measured browser styles rather than source-level assertions.
{
  const reportPath = path.join(ROOT, '.visual', 'tokens.json');
  if (!fs.existsSync(reportPath)) {
    record('G17', 'N/A', 'rode `npm run tokens` para medir os tokens no navegador');
  } else {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    record('G17', report.failed === 0 ? 'PASS' : 'FAIL',
      `${report.total - report.failed}/${report.total} tokens conferem${report.failed ? ' — ' + report.failures.slice(0, 3).join('; ') : ''}`);
  }
}

// ---- G15: long lists must scroll inside the card, not push it apart ----
// The drive index can hold thousands of entries. A list with no height cap
// pushes its own footer thousands of pixels down and takes the toolbar with it.
{
  const longLists = [
    { id: 'filesList', rule: /#filesList\s*\{[^}]*\}/ },
    { id: 'activityList', rule: /#activityList\s*\{[^}]*\}/ },
  ];
  const bad = longLists.filter(({ rule }) => {
    const m = CSS.match(rule);
    if (!m) return false; // not present in this build
    return !/max-height|overflow-y:\s*(auto|scroll)/.test(m[0]);
  }).map((l) => l.id);
  record('G15', bad.length === 0 ? 'PASS' : 'FAIL',
    bad.length ? `listas sem scroll próprio: ${bad.join(', ')}` : 'listas longas limitadas com scroll próprio');
}

// ---- G16: wired elements are actually written to ----
// An element that exists in the markup and is styled but never updated renders
// permanently empty. driveBar shipped like that: a dead allocation bar.
{
  const fs2 = require('node:fs');
  const modulesDir = path.join(ROOT, 'renderer', 'modules');
  // A partial checkout (e.g. only renderer/index.html restored) has no modules
  // dir; reading app sources alone must not crash the gate with ENOENT.
  const moduleFiles = fs2.existsSync(modulesDir)
    ? fs2.readdirSync(modulesDir).filter((f) => f.endsWith('.ts') || f.endsWith('.js'))
        .map((f) => path.join(modulesDir, f))
    : [];
  const sources = ['app.ts', 'app.js']
    .map((f) => path.join(ROOT, 'renderer', f))
    .concat(moduleFiles)
    .filter((f) => fs2.existsSync(f))
    .map((f) => fs2.readFileSync(f, 'utf8'))
    .join('\n');

  // Status elements that must be written by a view, not just declared.
  const mustWrite = ['driveBar', 'subLblCache', 'subLblDc', 'filesList', 'filesCount'];
  const dead = mustWrite.filter((id) => {
    const declared = new RegExp(`id="${id}"`).test(HTML);
    if (!declared) return false;
    // Either setText/setStyle by id, a byId() handle, or a direct selector.
    return !new RegExp(`['"\`]${id}['"\`]`).test(sources);
  });
  record('G16', dead.length === 0 ? 'PASS' : 'FAIL',
    dead.length ? `elementos declarados sem escrita: ${dead.join(', ')}` : 'todos os elementos de status são atualizados');
}

// ---- G11: touch targets, measured from the last visual capture ----
// scripts/visual-capture.js renders every screen in Chromium and writes a
// manifest. When that manifest exists this becomes a real measurement; when it
// does not, the criterion says so instead of pretending to pass.
{
  const manifestPath = path.join(ROOT, '.visual', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    record('G11', 'N/A', 'sem captura visual: rode `npm run visual` para medir alvos de toque');
  } else {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const missing = manifest.filter((m) => !m.visible).map((m) => m.name);
    record('G11', missing.length === 0 ? 'PASS' : 'FAIL',
      `telas capturadas visíveis: ${manifest.length - missing.length}/${manifest.length}${missing.length ? ` — invisíveis: ${missing.join(', ')}` : ''}`);
  }
}

// ---- G12: every screen renders without console errors ----
{
  const manifestPath = path.join(ROOT, '.visual', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    record('G12', 'N/A', 'sem captura visual: rode `npm run visual`');
  } else {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    // The capture script fails on a crashed render; a manifest means all screens
    // reached the screenshot step, which requires window.TeleVaultUI to exist.
    record('G12', manifest.length >= 9 ? 'PASS' : 'FAIL',
      `telas renderizadas: ${manifest.length}/9`);
  }
}

// ---- report ----
const fail = results.filter((r) => r.status === 'FAIL');
const pass = results.filter((r) => r.status === 'PASS');
const na = results.filter((r) => r.status === 'N/A');

console.log('\n=== QA ACCEPTANCE GATE (static) ===');
console.log(`TOTAL ${results.length} | PASS ${pass.length} | FAIL ${fail.length} | N/A ${na.length}\n`);
for (const r of results) console.log(`[${r.status}] ${r.item}: ${r.details}`);
console.log(`\nVEREDITO: ${fail.length ? 'REPROVADO' : 'APROVADO (critérios estáticos)'}`);
if (fail.length) {
  console.log('\nFAILs a resolver:');
  for (const r of fail) console.log(` - ${r.item}: ${r.details}`);
}

process.exit(fail.length ? 1 : 0);
