'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const desktopRoot = path.join(__dirname, '..');
// Normalize CRLF->LF: windows-latest checkouts materialize CRLF and the
// multi-line rootBlock regex below (\n before }) would not match (cf. #144).
const normalizeEol = (text) => text.replace(/\r\n/g, '\n');
const css = normalizeEol(fs.readFileSync(path.join(desktopRoot, 'renderer', 'style.css'), 'utf8'));
const authView = fs.readFileSync(path.join(desktopRoot, 'renderer', 'modules', 'auth-view.ts'), 'utf8');

function ruleFor(selectorPattern) {
  const match = css.match(new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : '';
}

const rootBlock = css.match(/:root\s*\{([\s\S]*?)\n\}/)[1];
const rootTokens = {};
for (const m of rootBlock.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
  rootTokens[m[1]] = m[2].trim();
}

function shadowOf(rule) {
  return (rule.match(/box-shadow\s*:\s*([^;]+);/) || [])[1];
}

test('botoes da tela de sincronia tem foco visivel (:focus-visible com outline)', () => {
  const focusRule = ruleFor('button\\.prim:focus-visible[^}]*');
  assert.ok(focusRule, 'regra :focus-visible para botoes nao encontrada');
  assert.match(focusRule, /outline\s*:/, 'foco visivel deve desenhar outline, nao apenas glow');
  assert.match(css, /button\.prim:focus-visible/);
  assert.match(css, /button\.sec:focus-visible/);
  assert.match(css, /\.ico-btn-sm:focus-visible/);
});

test('foco do .search-box-full input usa o mesmo anel do input global', () => {
  const searchFocus = ruleFor('\\.search-box-full input:focus');
  assert.ok(searchFocus, 'regra de foco do .search-box-full nao encontrada');
  assert.match(
    searchFocus,
    /box-shadow\s*:\s*inset 0 0 0 1\.5px var\(--ciano-container\)/,
    'anel divergente (1px var(--ciano)): alinhar ao input global',
  );
  const globalFocus = ruleFor('input:focus,\\s*select:focus');
  assert.equal(shadowOf(searchFocus), shadowOf(globalFocus));
});

test('rgba literais da tela de sincronia viram tokens em :root', () => {
  const outsideRoot = css.replace(/:root\s*\{[\s\S]*?\n\}/g, '');
  assert.doesNotMatch(outsideRoot, /rgba\(208,\s*199,\s*255/, 'rgba literal do .chat-avatar.channel');
  assert.doesNotMatch(outsideRoot, /\.pending-row\s*\{[^}]*rgba\(28,\s*32,\s*39/, 'rgba literal do .pending-row');
  assert.doesNotMatch(outsideRoot, /\.pending-row:hover\s*\{[^}]*rgba\(28,\s*32,\s*39/, 'rgba literal do .pending-row:hover');
  assert.doesNotMatch(outsideRoot, /\.pending-status\s*\{[^}]*rgba\(34,\s*225,\s*255,\s*0\.1\)/, 'rgba literal do .pending-status');
  for (const token of ['--chat-channel-bg', '--pending-divider', '--pending-hover-bg', '--pending-status-bg']) {
    assert.match(css, new RegExp(`(^|[^\\w-])${token}\\s*:`), `token ${token} nao definido em :root`);
    assert.ok(css.includes(`var(${token})`), `token ${token} definido mas nao usado`);
  }
});

test('.folder-actions fica opaco tambem com :focus-within no card', () => {
  const focusWithin = ruleFor('\\.folder-card:focus-within \\.folder-actions');
  assert.ok(focusWithin, '.folder-card:focus-within .folder-actions nao encontrada');
  assert.match(focusWithin, /opacity\s*:\s*1/);
});

// ---- F2 grupo 1: foco P1 ----

test('.api-header e operavel por teclado e tem :focus-visible', () => {
  assert.match(css, /\.api-header:focus-visible/, ':focus-visible da .api-header ausente');
  const bindSection = authView.slice(authView.indexOf('private _bindApiSection'), authView.indexOf('private _bindTabs'));
  assert.ok(bindSection.length > 0, '_bindApiSection nao encontrado');
  assert.match(bindSection, /addEventListener\('keydown'/, 'keydown nao ligado no toggle');
  assert.match(bindSection, /'Enter'/, 'Enter nao tratado no toggle');
  assert.match(bindSection, /\.click\(\)/, 'toggle nao replica o clique via teclado');
});

test('.search-box-reg input:focus usa o mesmo anel do .search-box-full', () => {
  const regFocus = ruleFor('\\.search-box-reg input:focus');
  assert.ok(regFocus, 'regra de foco do .search-box-reg nao encontrada');
  assert.equal(shadowOf(regFocus), shadowOf(ruleFor('\\.search-box-full input:focus')));
});

test('.stepper-box tem anel via :focus-within', () => {
  const focusWithin = ruleFor('\\.stepper-box:focus-within');
  assert.ok(focusWithin, '.stepper-box:focus-within nao encontrada');
  assert.match(focusWithin, /box-shadow\s*:\s*inset 0 0 0 1\.5px var\(--ciano-container\)/);
});

// ---- F2 grupo 2: foco compartilhado P2 ----

test('classes interativas P2 compartilham :focus-visible com outline', () => {
  const selectors = [
    '.titlebar-update-btn:focus-visible',
    '.titlebar-update-trigger:focus-visible',
    '.link-cyan:focus-visible',
    '.link-muted-center:focus-visible',
    '.tree-chevron-btn:focus-visible',
    '.cat-btn:focus-visible',
    '.stepper-arrows button:focus-visible',
    '.pm-btn:focus-visible',
    '.btn-eye-sm:focus-visible',
  ];
  for (const selector of selectors) {
    assert.ok(css.includes(selector), `${selector} ausente da regra compartilhada`);
  }
  const sharedRule = ruleFor('\\.titlebar-update-btn:focus-visible[^}]*');
  assert.match(sharedRule, /outline\s*:\s*2px solid var\(--ciano-container\)/);
});

test('.bot-repeater-row input:focus desenha o anel global', () => {
  const rule = ruleFor('\\.bot-repeater-row input:focus');
  assert.ok(rule, 'regra de foco do .bot-repeater-row nao encontrada');
  assert.match(rule, /box-shadow\s*:\s*inset 0 0 0 1\.5px var\(--ciano-container\)/);
});

// ---- F2 grupo 3: tokens ----

test('grupos outline-var, erro e roxo saem dos literais rgba (exceto box-shadow)', () => {
  const outsideRoot = css.replace(/:root\s*\{[\s\S]*?\n\}/g, '');
  const stripped = outsideRoot
    .split('\n')
    .map((line) => line.replace(/box-shadow\s*:[^;}]*/g, ''))
    .join('\n');
  assert.doesNotMatch(stripped, /rgba\(59,\s*73,\s*76/, 'rgba(59,73,76) fora de token/shadow');
  assert.doesNotMatch(stripped, /rgba\(147,\s*0,\s*10/, 'rgba(147,0,10) fora de token/shadow');
  assert.doesNotMatch(stripped, /rgba\(168,\s*85,\s*247/, 'rgba(168,85,247) fora de token/shadow');
  assert.doesNotMatch(stripped, /\.tr-row\s*\{[^}]*rgba\(28,\s*32,\s*39/, 'rgba literal do .tr-row');
  assert.doesNotMatch(stripped, /\.tr-row:hover\s*\{[^}]*rgba\(28,\s*32,\s*39/, 'rgba literal do .tr-row:hover');
  assert.match(css, /color-mix\(in srgb, var\(--outline-var\) \d+%/, 'outline-var deve virar color-mix sobre o token');
  assert.match(css, /color-mix\(in srgb, var\(--purple-accent\) \d+%/, 'roxo deve virar color-mix sobre --purple-accent');
  for (const token of ['--erro-alpha-25', '--erro-alpha-30', '--erro-alpha-35', '--erro-alpha-38']) {
    assert.match(css, new RegExp(`(^|[^\\w-])${token}\\s*:`), `token ${token} nao definido em :root`);
    assert.ok(css.includes(`var(${token})`), `token ${token} definido mas nao usado`);
  }
  assert.ok(css.includes('var(--pending-divider)'), '.tr-row deve reusar --pending-divider');
});

// ---- F2 grupo 4: piso de 24px (AA) ----

function paddingBlock(rule) {
  const match = rule.match(/padding\s*:\s*([^;]+);/);
  if (!match) return 0;
  const parts = match[1].trim().split(/\s+/).map((value) => parseFloat(value) || 0);
  const top = parts[0];
  const bottom = parts.length >= 3 ? parts[2] : parts[0];
  return top + bottom;
}

function borderBlock(rule) {
  const match = rule.match(/border(?:-width)?\s*:\s*(?:1px|0\.5px)/);
  return match ? 2 : 0;
}

function lineHeightOf(rule) {
  const direct = rule.match(/line-height\s*:\s*(\d+(?:\.\d+)?)px/);
  if (direct) return parseFloat(direct[1]);
  const shorthand = rule.match(/font\s*:[^;]*?(\d+)px\/(\d+(?:\.\d+)?)px/);
  if (shorthand) return parseFloat(shorthand[2]);
  const viaToken = rule.match(/font\s*:[^;]*?\/var\((--[\w-]+)\)/);
  if (viaToken && rootTokens[viaToken[1]]) return parseFloat(rootTokens[viaToken[1]]);
  return 0;
}

function targetHeight(selectorPattern, fallbackContentHeight) {
  const rule = ruleFor(selectorPattern);
  assert.ok(rule, `regra ${selectorPattern} nao encontrada`);
  const fixed = rule.match(/height\s*:\s*(\d+)px/);
  const content = fixed ? parseFloat(fixed[1]) : (lineHeightOf(rule) || fallbackContentHeight || 0);
  const padding = fixed ? 0 : paddingBlock(rule);
  return content + padding + (fixed ? 0 : borderBlock(rule));
}

test('alvos P2/P3 atingem o piso de 24px de altura (WCAG AA)', () => {
  assert.ok(targetHeight('\\.link-cyan') >= 24, 'link-cyan < 24px');
  assert.ok(targetHeight('\\.link-muted-center') >= 24, 'link-muted-center < 24px');
  assert.ok(targetHeight('\\.titlebar-update-btn') >= 24, 'titlebar-update-btn < 24px');
  assert.ok(targetHeight('\\.titlebar-update-trigger') >= 24, 'titlebar-update-trigger < 24px');
  // icone ico-13 (13px) montado em files-renderers.ts
  assert.ok(targetHeight('\\.tree-chevron-btn', 13) >= 24, 'tree-chevron-btn < 24px');
  // svg interno de 15px declarado em .btn-eye-sm svg
  assert.ok(targetHeight('\\.btn-eye-sm', 15) >= 24, 'btn-eye-sm < 24px');
});

test('stepper-arrows e pm-btn respeitam 24px nas duas dimensoes', () => {
  for (const pattern of ['\\.stepper-arrows button', '\\.pm-btn']) {
    const rule = ruleFor(pattern);
    assert.ok(rule, `regra ${pattern} nao encontrada`);
    const dimension = (property) => {
      const fixed = rule.match(new RegExp(`${property}\\s*:\\s*(\\d+)px`));
      const minimum = rule.match(new RegExp(`min-${property}\\s*:\\s*(\\d+)px`));
      return Math.max(fixed ? parseInt(fixed[1], 10) : 0, minimum ? parseInt(minimum[1], 10) : 0);
    };
    assert.ok(dimension('width') >= 24, `${pattern} largura < 24px`);
    assert.ok(dimension('height') >= 24, `${pattern} altura < 24px`);
  }
});

// Onda 4 (2026-12-12): .crumb-btn removido do CSS após grep provar zero uso
// no renderer compilado — asserção invertida trava a regressão (morto não volta).
test('.crumb-btn segue removido (CSS morto provado por grep na Onda 4)', () => {
  assert.doesNotMatch(css, /(^|[\s,}])\.crumb-btn[\s:{.,]/, '.crumb-btn voltou ao CSS sem uso no compilado');
});
