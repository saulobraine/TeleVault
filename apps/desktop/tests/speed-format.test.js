const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const domSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'dom.js'), 'utf8');
const ctx = vm.createContext({ window: {} });
vm.runInContext(domSrc, ctx, { filename: 'renderer/modules/dom.js' });
const fmtVel = ctx.window.TeleVaultUI && ctx.window.TeleVaultUI.Formatters && ctx.window.TeleVaultUI.Formatters.speed;

test('renderer fmtVel: velocidade pt-BR (0/stall, B/s, KB/s, MB/s)', () => {
  assert.ok(fmtVel, 'Formatters.speed não encontrado em renderer/modules/dom.js');
  assert.equal(fmtVel(0), '0 MB/s');
  assert.equal(fmtVel(NaN), '0 MB/s');
  assert.equal(fmtVel(-1), '0 MB/s');
  assert.equal(fmtVel(500), '500 B/s');
  assert.equal(fmtVel(512 * 1024), '512 KB/s');
  assert.equal(fmtVel(2 * 1048576), '2,0 MB/s');
});
