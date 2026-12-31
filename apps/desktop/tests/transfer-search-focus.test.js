const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cssPath = path.join(__dirname, '..', 'renderer', 'style.css');
const css = fs.readFileSync(cssPath, 'utf8');

test('filtro da fila mantém tamanho e aparência ao receber foco', () => {
  const base = css.match(/\.search-mini input\s*\{([^}]*)\}/)?.[1] ?? '';
  const focus = css.match(/\.search-mini input:focus\s*\{([^}]*)\}/)?.[1] ?? '';

  assert.match(base, /width:\s*155px/);
  assert.match(base, /min-width:\s*155px/);
  assert.match(base, /max-width:\s*155px/);
  assert.match(focus, /width:\s*155px/);
  assert.match(focus, /min-width:\s*155px/);
  assert.match(focus, /max-width:\s*155px/);
  assert.match(focus, /background:\s*var\(--surface\)/);
  assert.match(focus, /box-shadow:\s*none/);
  assert.doesNotMatch(focus, /195px|var\(--ciano-container\)|rgba\(/);
});
