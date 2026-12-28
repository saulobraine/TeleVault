'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
function loadHelpers() {
  const context = { TeleVaultUI: {}, console, Map, Set, Math, String, Number, Array, Object };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'renderer/modules/files-helpers.js'), 'utf8'), context);
  return context.TeleVaultUI;
}

test('retém somente arquivos que falharam em lote parcial, inclusive dentro de pastas', () => {
  const ui = loadHelpers();
  const pending = [
    { name: 'ok.txt', isFolder: false, sizeLabel: '1 KB', category: 'Arquivo', localPath: 'C:/ok.txt', relativePath: 'ok.txt' },
    { name: 'Pasta', isFolder: true, sizeLabel: '3 KB', category: 'Pastas', files: [
      { localPath: 'C:/Pasta/a.txt', relativePath: 'Pasta/a.txt' },
      { localPath: 'C:/Pasta/b.txt', relativePath: 'Pasta/b.txt' },
    ] },
  ];

  const remaining = ui.retainFailedUploadItems('/', pending, ['/Pasta/b.txt']);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].name, 'Pasta');
  assert.deepEqual(Array.from(remaining[0].files, (file) => file.relativePath), ['Pasta/b.txt']);
  assert.equal(remaining[0].itemCount, '1 item');
});

test('sem caminhos de falha mantém fila intacta para não descartar dados em resposta incompleta', () => {
  const ui = loadHelpers();
  const pending = [{ name: 'x.txt', isFolder: false, sizeLabel: '1 KB', category: 'Arquivo', localPath: 'C:/x.txt', relativePath: 'x.txt' }];
  const remaining = ui.retainFailedUploadItems('/', pending, []);
  assert.deepEqual(Array.from(remaining), pending);
  assert.notEqual(remaining, pending);
});
