const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// Extrai fmtVel() do renderer sem carregar o DOM (app.js não é módulo).
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
const m = src.match(/function fmtVel\(bps\) \{[\s\S]*?\n\}/);
const fmtVel = m ? eval(`(${m[0]})`) : null;

test('renderer fmtVel: velocidade pt-BR (0/stall, B/s, KB/s, MB/s)', () => {
  assert.ok(fmtVel, 'fmtVel não encontrado em renderer/app.js');
  assert.equal(fmtVel(0), '0 MB/s');
  assert.equal(fmtVel(NaN), '0 MB/s');
  assert.equal(fmtVel(-1), '0 MB/s');
  assert.equal(fmtVel(500), '500 B/s');
  assert.equal(fmtVel(512 * 1024), '512 KB/s');
  assert.equal(fmtVel(2 * 1048576), '2,0 MB/s');
});
