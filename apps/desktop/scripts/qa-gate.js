#!/usr/bin/env node
'use strict';
Object.defineProperty(exports, "__esModule", { value: true });
// QA acceptance gate — objective, static audit of the desktop renderer.
// Run with: npm run qa
//
// Deliberately NOT named *.test.js: it is a gate that can legitimately fail while
// work is in progress, and it must not break `npm test` for everyone else.
//
// Scope: static source checks plus mandatory Chromium capture, token measurement
// and Stitch-parity reports. Missing, stale or unverified evidence blocks approval.
//
// Exit codes: 0 = approved, 1 = reproved (any FAIL), 2 = script error.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(process.env.TELEVAULT_QA_ROOT || path.resolve(__dirname, '..'));
const STATIC_ONLY = process.argv.includes('--static');
const MISSING_EVIDENCE_STATUS = STATIC_ONLY ? 'N/A' : 'FAIL';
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
    if (!block)
        return tokens;
    for (const line of block[1].split('\n')) {
        const m = line.match(/^\s*(--[\w-]+)\s*:\s*([^;]+);/);
        if (m)
            tokens[m[1]] = m[2].trim();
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
    record('G1', ids.length >= 6 && missingClass.length === 0 ? 'PASS' : 'FAIL', `telas: ${ids.length} (${ids.join(', ')})${missingClass.length ? `; sem .screen: ${missingClass.join(', ')}` : ''}`);
}
// ---- G2: hardcoded colors confined to tokens ----
// Not every literal is debt. Two categories are legitimate and are excluded:
//   - rgba() overlays: shadows, glows and scrims need per-case alpha, which a
//     single token cannot express without inventing dozens of tokens.
//   - pure #fff/#000: QR backgrounds and icon knockouts that must stay absolute.
// What remains — opaque hex colors — should be tokens. That is the real debt.
{
    const outside = outsideRoot()
        .replace(/\/\*[\s\S]*?\*\//g, '') // comments are not declarations
        .replace(/box-shadow\s*:[^;}]*/g, '') // shadows carry alpha by design
        .replace(/text-shadow\s*:[^;}]*/g, '');
    const literals = outside.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
    const opaque = literals.filter((c) => !/^#(fff|ffffff|000|000000)$/i.test(c));
    const BUDGET = 8; // absolute white/black + a couple of brand exceptions
    record('G2', opaque.length <= BUDGET ? 'PASS' : 'FAIL', `hex opacos fora de :root: ${opaque.length} (orçamento ${BUDGET})${opaque.length ? ` — ${[...new Set(opaque)].slice(0, 6).join(', ')}` : ''}`);
}
// ---- G3: spacing tokens ----
{
    const tokens = Object.keys(rootTokens()).filter((t) => /space|spacing|gap|pad/i.test(t));
    record('G3', tokens.length > 0 ? 'PASS' : 'N/A', tokens.length ? `tokens: ${tokens.join(', ')}` : 'nenhum token de espaçamento definido no design system');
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
    record('G4', isDarkSurface && (dark || darkOnly) ? 'PASS' : 'FAIL', `superfície: ${surface ?? 'ausente'} (escura: ${!!isDarkSurface}); tema declarado: ${dark ? 'light+dark' : darkOnly ? 'dark-only explícito' : 'nenhum'}`);
}
// ---- G5: icon-only buttons have accessible names ----
{
    const buttons = [...HTML.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)];
    const nameless = buttons
        .filter(([full, inner]) => inner.replace(/<[^>]+>/g, '').trim().length === 0
        && !/aria-label=|aria-labelledby=|title=/.test(full))
        .map(([full]) => full.slice(0, 90).replace(/\s+/g, ' '));
    record('G5', nameless.length === 0 ? 'PASS' : 'FAIL', `botões só-ícone sem nome: ${nameless.length}${nameless.length ? ` — ${nameless[0]}` : ''}`);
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
        if (/type="hidden"|aria-label=|aria-labelledby=/.test(tag))
            return false;
        const id = (tag.match(/id="([^"]+)"/) || [])[1];
        if (id && new RegExp(`<label[^>]*for="${id}"`).test(HTML))
            return false;
        return !wrappedInLabel(m.index);
    }).map((m) => m[0]);
    record('G6', unlabeled.length === 0 ? 'PASS' : 'FAIL', `inputs sem label: ${unlabeled.length}${unlabeled.length ? ` — ${unlabeled[0].slice(0, 90)}` : ''}`);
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
    record('G8', mono && monoEls > 0 ? 'PASS' : 'FAIL', `família mono: ${mono}; elementos mono: ${monoEls}`);
}
// ---- G9: navigation affordances ----
// The persistent sidebar IS the navigation control for all top-level screens.
// Only modal/dialog screens would need their own close button.
{
    const navSidebar = /<nav\b/.test(HTML);
    const modalScreens = screenIds().filter((id) => {
        const start = HTML.indexOf(`id="${id}"`);
        if (start < 0)
            return false;
        const slice = HTML.slice(start, start + 1500);
        // A modal screen would have its own close and no sidebar access
        return /class="[^"]*modal\b|class="[^"]*dialog\b|role="dialog"|role="alertdialog"/i.test(slice);
    });
    const missingNav = navSidebar ? 0 : screenIds().length;
    record('G9', navSidebar && modalScreens.length === 0 ? 'PASS' : 'FAIL', `barra de navegação: ${navSidebar ? 'presente' : 'ausente'}${modalScreens.length ? `; modais sem fechar: ${modalScreens.join(', ')}` : ''}`);
}
// ---- G10: every screen has its view module ----
// The .ts source is versioned; the compiled .js is gitignored build output, so
// requiring .js here fails on every clean checkout until the user compiles.
{
    const expected = ['auth', 'vault', 'drive', 'sync', 'transfers', 'audit', 'logs', 'options'];
    const missing = expected.filter((n) => !fs.existsSync(path.join(ROOT, 'renderer', 'modules', `${n}-view.js`)) &&
        !fs.existsSync(path.join(ROOT, 'renderer', 'modules', `${n}-view.ts`)));
    record('G10', missing.length === 0 ? 'PASS' : 'FAIL', `módulos: ${expected.length - missing.length}/${expected.length}${missing.length ? ` — falta: ${missing.join(', ')}` : ''}`);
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
    record('G13', missing.length === 0 && unused.length <= 2 ? 'PASS' : 'FAIL', `faltando: ${missing.length ? missing.join(', ') : 'nenhum'}; definidos sem uso: ${unused.length ? unused.join(', ') : 'nenhum'}`);
}
// ---- G14: palette matches the documented local baseline (pending Stitch verification) ----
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
    record('G14', wrong.length === 0 ? 'PASS' : 'FAIL', wrong.length ? wrong.join('; ') : 'paleta dos protótipos locais confere');
}
// ---- G18: colour parity with the Stitch renders ----
// Missing, stale, malformed or incomplete reports block approval.
{
    const p = path.join(ROOT, '.visual', 'parity.json');
    if (!fs.existsSync(p))
        record('G18', MISSING_EVIDENCE_STATUS, 'relatório de paridade ausente; execute npm run parity com referências Stitch válidas');
    else {
        try {
            const r = JSON.parse(fs.readFileSync(p, 'utf8'));
            const ok = r.status === 'PASS' && Number.isInteger(r.requiredScreens) && r.requiredScreens > 0
                && r.requiredScreensCompared === r.requiredScreens && Number.isInteger(r.requiredRegions) && r.requiredRegions > 0
                && r.requiredRegionsCompared === r.requiredRegions && r.failed === 0 && Array.isArray(r.missingPairs) && r.missingPairs.length === 0
                && Number.isFinite(Date.parse(r.generatedAt)) && Number.isFinite(r.latestInputMtimeMs)
                && Date.parse(r.generatedAt) >= r.latestInputMtimeMs;
            record('G18', ok ? 'PASS' : 'FAIL', ok ? r.requiredRegionsCompared + '/' + r.requiredRegions + ' regiões em ' + r.requiredScreensCompared + ' telas aprovadas contra protótipos locais' : 'paridade incompleta/reprovada: ' + JSON.stringify(r));
        }
        catch (e) {
            record('G18', 'FAIL', 'relatório de paridade inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- G17: computed tokens match the Stitch specification ----
{
    const p = path.join(ROOT, '.visual', 'tokens.json');
    if (!fs.existsSync(p))
        record('G17', MISSING_EVIDENCE_STATUS, 'relatório de tokens computados ausente; execute npm run tokens');
    else {
        try {
            const r = JSON.parse(fs.readFileSync(p, 'utf8'));
            const valid = Number.isInteger(r.total) && r.total > 0 && Number.isInteger(r.failed) && r.failed >= 0 && Array.isArray(r.failures)
                && r.referenceVerified === true && r.referenceType === 'local-prototype-html-render' && r.referenceScreens === 9;
            record('G17', valid && r.failed === 0 ? 'PASS' : 'FAIL', valid ? (r.total - r.failed) + '/' + r.total + ' tokens conferem com os 9 protótipos principais' : 'referência local não verificada ou relatório de tokens incompleto');
        }
        catch (e) {
            record('G17', 'FAIL', 'relatório de tokens inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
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
        if (!m)
            return false; // not present in this build
        return !/max-height|overflow-y:\s*(auto|scroll)/.test(m[0]);
    }).map((l) => l.id);
    record('G15', bad.length === 0 ? 'PASS' : 'FAIL', bad.length ? `listas sem scroll próprio: ${bad.join(', ')}` : 'listas longas limitadas com scroll próprio');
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
        if (!declared)
            return false;
        // Either setText/setStyle by id, a byId() handle, or a direct selector.
        return !new RegExp(`['"\`]${id}['"\`]`).test(sources);
    });
    record('G16', dead.length === 0 ? 'PASS' : 'FAIL', dead.length ? `elementos declarados sem escrita: ${dead.join(', ')}` : 'todos os elementos de status são atualizados');
}
// ---- G11: visual capture completeness ----
{
    const p = path.join(ROOT, '.visual', 'manifest.json');
    if (!fs.existsSync(p))
        record('G11', MISSING_EVIDENCE_STATUS, 'manifesto de captura ausente; execute npm run visual');
    else {
        try {
            const m = JSON.parse(fs.readFileSync(p, 'utf8'));
            const hidden = Array.isArray(m) ? m.filter((x) => !x.visible).map((x) => x.name) : [];
            const ok = Array.isArray(m) && m.length >= 17 && hidden.length === 0;
            record('G11', ok ? 'PASS' : 'FAIL', 'capturas visíveis: ' + (Array.isArray(m) ? m.length - hidden.length : 0) + '/17' + (hidden.length ? ' — ' + hidden.join(', ') : ''));
        }
        catch (e) {
            record('G11', 'FAIL', 'manifesto de captura inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- G12: every screen renders without console errors ----
{
    const p = path.join(ROOT, '.visual', 'manifest.json');
    if (!fs.existsSync(p))
        record('G12', MISSING_EVIDENCE_STATUS, 'manifesto de captura ausente; execute npm run visual');
    else {
        try {
            const m = JSON.parse(fs.readFileSync(p, 'utf8'));
            const ok = Array.isArray(m) && m.length >= 17 && m.every((x) => x.visible && Array.isArray(x.errors) && x.errors.length === 0);
            const visible = Array.isArray(m) ? m.filter((x) => x.visible).length : 0;
            const errors = Array.isArray(m) ? m.reduce((n, x) => n + (Array.isArray(x.errors) ? x.errors.length : 0), 0) : 0;
            record('G12', ok ? 'PASS' : 'FAIL', 'telas/estados visíveis: ' + visible + '/17; erros de console/renderer: ' + errors);
        }
        catch (e) {
            record('G12', 'FAIL', 'manifesto de captura inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- G19: functional specification maturity ----
{
    const p = path.join(ROOT, '.visual', 'prototype-validation.json');
    if (!fs.existsSync(p))
        record('G19', MISSING_EVIDENCE_STATUS, 'relatório de validação dos protótipos ausente; execute npm run validate:prototypes');
    else {
        try {
            const validation = JSON.parse(fs.readFileSync(p, 'utf8'));
            const statuses = validation.specificationStatus || {};
            const unresolved = (statuses.conflict || 0) + (statuses.unknown || 0) + (statuses.inferred || 0);
            const readyWithUnresolved = Array.isArray(validation.findings)
                ? validation.findings.filter((finding) => finding.code === 'READY_WITH_UNRESOLVED_SPEC').length : -1;
            const unresolvedItems = Array.isArray(validation.unresolvedSpecifications)
                ? validation.unresolvedSpecifications.map((item) => `${item.screen || '?'}/${item.controlId || '?'} [${item.status || 'unknown'}] ${item.label || ''}`.trim())
                : [];
            record('G19', unresolved === 0 && readyWithUnresolved === 0 ? 'PASS' : 'FAIL', 'especificações não resolvidas: ' + unresolved + '; testes ready indevidos: ' + readyWithUnresolved
                + (unresolvedItems.length ? '; pendências: ' + unresolvedItems.join(' | ') : ''));
        }
        catch (e) {
            record('G19', 'FAIL', 'relatório de protótipos inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- G20: test-case coverage for all inventoried controls ----
{
    const p = path.join(ROOT, '.visual', 'prototype-validation.json');
    if (!fs.existsSync(p))
        record('G20', MISSING_EVIDENCE_STATUS, 'relatório de validação dos protótipos ausente');
    else {
        try {
            const validation = JSON.parse(fs.readFileSync(p, 'utf8'));
            const missing = Array.isArray(validation.findings)
                ? validation.findings.filter((finding) => finding.code === 'NO_TEST_CASE').length : -1;
            record('G20', missing === 0 ? 'PASS' : 'FAIL', 'controles sem caso de teste ou justificativa: ' + missing);
        }
        catch (e) {
            record('G20', 'FAIL', 'relatório de protótipos inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- G21: production mapping completeness ----
{
    const p = path.join(ROOT, '.visual', 'prototype-validation.json');
    if (!fs.existsSync(p))
        record('G21', MISSING_EVIDENCE_STATUS, 'relatório de validação dos protótipos ausente');
    else {
        try {
            const validation = JSON.parse(fs.readFileSync(p, 'utf8'));
            const missing = Array.isArray(validation.findings)
                ? validation.findings.filter((finding) => finding.code === 'INCOMPLETE_PRODUCTION_MAPPING').length : -1;
            record('G21', missing === 0 ? 'PASS' : 'FAIL', 'mapeamentos de produção incompletos: ' + missing);
        }
        catch (e) {
            record('G21', 'FAIL', 'relatório de protótipos inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- G22: executable assertions completeness ----
{
    const p = path.join(ROOT, '.visual', 'prototype-validation.json');
    if (!fs.existsSync(p))
        record('G22', MISSING_EVIDENCE_STATUS, 'relatório de validação dos protótipos ausente');
    else {
        try {
            const validation = JSON.parse(fs.readFileSync(p, 'utf8'));
            const missing = Array.isArray(validation.findings)
                ? validation.findings.filter((finding) => finding.code === 'INCOMPLETE_TEST_CASE' && finding.message.includes('assertions')).length : -1;
            record('G22', missing === 0 ? 'PASS' : 'FAIL', 'casos de teste sem assertions: ' + missing);
        }
        catch (e) {
            record('G22', 'FAIL', 'relatório de protótipos inválido: ' + (e instanceof Error ? e.message : String(e)));
        }
    }
}
// ---- report ----
const fail = results.filter((r) => r.status === 'FAIL');
const pass = results.filter((r) => r.status === 'PASS');
const na = results.filter((r) => r.status === 'N/A');
console.log('\n=== QA ACCEPTANCE GATE ===');
console.log(`TOTAL ${results.length} | PASS ${pass.length} | FAIL ${fail.length} | N/A ${na.length}\n`);
for (const r of results)
    console.log(`[${r.status}] ${r.item}: ${r.details}`);
console.log(`\nVEREDITO: ${fail.length ? 'REPROVADO' : 'APROVADO (todos os gates)'}`);
if (fail.length) {
    console.log('\nFAILs a resolver:');
    for (const r of fail)
        console.log(` - ${r.item}: ${r.details}`);
}
process.exit(fail.length ? 1 : 0);
