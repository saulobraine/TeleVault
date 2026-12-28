'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('campo de senha mestra atual é editável, rotulado e usa o mesmo id em produção', () => {
  const prototype = fs.readFileSync(path.join(ROOT, 'prototypes/opcoes/index.html'), 'utf8');
  const production = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
  const prototypeInput = prototype.match(/<input[^>]*id="inpVaultCurrentPassword"[^>]*>/);
  const prototypeLabel = prototype.match(/<label[^>]*for="inpVaultCurrentPassword"[^>]*>Senha mestra atual<\/label>/);
  const productionInput = production.match(/<input[^>]*id="inpVaultCurrentPassword"[^>]*>/);
  assert.ok(prototypeInput, 'protótipo declara o id semântico usado em produção');
  assert.ok(prototypeLabel, 'label está associado ao campo');
  assert.ok(productionInput, 'campo correspondente existe em produção');
  assert.match(prototypeInput[0], /type="password"/);
  assert.match(prototypeInput[0], /autocomplete="current-password"/);
  assert.match(prototypeInput[0], /placeholder=/);
  assert.doesNotMatch(prototypeInput[0], /readonly|disabled/);
  assert.match(productionInput[0], /type="password"/);
});
