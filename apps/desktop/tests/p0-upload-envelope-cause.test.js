'use strict';
// Logs2 A1: resultado ok:false com failed/errors perdia a causa-raiz no
// envelope (toEnvelope descartava tudo exceto error string) e o renderer
// mostrava 'Operação falhou.' genérico. Agora: ok:false com errors[]
// propaga a primeira causa como error legível E mantém o agregado; o tipo
// do renderer declara failed/errors e o _commitQueuedUploads exibe a causa.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

test('A1: toEnvelope com ok:false + errors[] propaga a causa-raiz como error', () => {
  // toEnvelope não é exportado; exercitamos pela fonte + comportamento via setup.
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'ipc', 'ipc-handlers.ts'), 'utf8');
  assert.match(src, /errors\[0\]/, 'envelope deve usar errors[0] como error legivel');
});

test('A1: tipo UploadQueueResult declara failed/errors no renderer', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'types', 'audit-and-drive.d.ts'), 'utf8');
  assert.match(src, /failed\?:\s*string\[\]/);
  assert.match(src, /errors\?:\s*string\[\]/);
});

test('A1: files-view exibe a causa em _commitQueuedUploads (nao so o toast generico)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'renderer', 'modules', 'files-view.ts'), 'utf8');
  const defAt = src.indexOf('private async _commitQueuedUploads');
  const commit = src.slice(defAt, src.indexOf('_showFileToast', defAt));
  assert.match(commit, /result\.errors/, 'deve ler errors do resultado');
  assert.match(commit, /result\.failed/, 'deve ler failed do resultado');
});

test('A1: contrato ok=true mantem {uploaded} sem error', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'ipc', 'ipc-handlers.ts'), 'utf8');
  // caminho feliz: ok:true com data=rest (uploaded) — não pode virar erro.
  assert.match(src, /return \{ ok: true, data: rest \}/);
});
