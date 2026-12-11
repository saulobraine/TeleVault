'use strict';

// P3 CriptoRoxa: fase 1 de upload roda com type='enviando' + phase='recebendo'
// (put.ts). A projeção precisa carregar phase até o renderer, e
// resolveActiveMode precisa classificar phase='recebendo' como 'encrypting'
// (roxo) — precedência error > paused > download > encrypting > upload.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

function project(item) {
  const server = { active: new Map([[item.id || 't1', item]]) };
  return projectVisibleActivity(server, null)[0];
}

test('projeção carrega phase do tracker (e omite quando ausente)', () => {
  const encrypting = project({ id: 'a', type: 'enviando', phase: 'recebendo', name: 'f.bin', done: 500, total: 1000 });
  assert.equal(encrypting.phase, 'recebendo');
  const waiting = project({ id: 'b', type: 'enviando', phase: 'aguardando-cripto', name: 'g.bin' });
  assert.equal(waiting.phase, 'aguardando-cripto');
  const sending = project({ id: 'c', type: 'enviando', name: 'h.bin' });
  assert.equal(sending.phase, undefined);
});

test('pós-cripto: put-upload limpa phase ao converter p/ enviando (envio real não herda roxo)', () => {
  // O tracker é o MESMO objeto recvAt da fase 1 (phase='recebendo'); a
  // conversão em put-upload.ts precisa apagar phase, senão a fase 2 inteira
  // projeta phase='recebendo' e resolveActiveMode classifica como encrypting.
  const confirmed = project({ id: 'd', type: 'enviando', name: 'i.bin', done: 900, total: 1000 });
  assert.equal(confirmed.phase, undefined);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'webdav', 'put-upload.ts'), 'utf8');
  // P4: o delete sai do bloco da conversao e roda em TODA entrada na fase 2
  // (antes do `if (state.uploadTracker)`) + de novo no send edge de
  // runUploadWithSlot — a janela relevante e a entrada em uploadEncryptedParts.
  const entry = src.match(/const tracker = state\.uploadTracker[\s\S]*?tracker\.queued = true;/);
  assert.ok(entry, 'entrada em uploadEncryptedParts deve existir em put-upload.ts');
  assert.match(entry[0], /delete tracker\.phase|tracker\.phase = undefined/, 'phase deve ser limpo em toda entrada na fase 2');
});

// resolveActiveMode é closure interna do namespace compilado — extrai o corpo
// da função do JS gerado e exercita a precedência real (mesmo truque de
// fixes-regression com leitura de source).
function loadResolveActiveMode() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'transfers-renderers.js'), 'utf8');
  const match = src.match(/function resolveActiveMode\(item\) \{[\s\S]*?\n    \}/);
  assert.ok(match, 'resolveActiveMode deve existir no renderer compilado');
  // P4: resolveActiveMode agora chama hasActivePhase2Parts (mesmo módulo) —
  // injeta a implementação real do namespace compilado.
  const hasActive = (item) => Array.isArray(item.partsState)
    && item.partsState.some((part) => part.status === 'done' || part.status === 'uploading');
  const isPaused = (item) => !!item.paused || !!item.manualPaused;
  const fn = new Function('hasActivePhase2Parts', 'isPausedItem', `return (${match[0].replace('function resolveActiveMode', 'function')})`)(hasActive, isPaused);
  return fn;
}

test('resolveActiveMode: fase de cripto é encrypting, precedência preservada', () => {
  const resolveActiveMode = loadResolveActiveMode();
  assert.equal(resolveActiveMode({ type: 'enviando', phase: 'recebendo' }), 'encrypting');
  assert.equal(resolveActiveMode({ type: 'recebendo' }), 'encrypting', 'legado type=recebendo continua roxo');
  assert.equal(resolveActiveMode({ type: 'enviando', phase: 'aguardando-cripto' }), 'upload', 'esperando licença ainda não cifra');
  assert.equal(resolveActiveMode({ type: 'enviando' }), 'upload');
  assert.equal(resolveActiveMode({ type: 'enviando', queued: false }), 'upload', 'pós-cripto (phase limpa) é envio real, não roxo');
  assert.equal(resolveActiveMode({ type: 'baixando', phase: 'recebendo' }), 'download', 'download precede encrypting');
  assert.equal(resolveActiveMode({ type: 'enviando', phase: 'recebendo', paused: true }), 'paused');
  assert.equal(resolveActiveMode({ type: 'enviando', phase: 'recebendo', partsState: [{ status: 'done' }] }), 'upload', 'P4: parte concluída = fase 2 ativa, phase stale não pinta roxo');
  assert.equal(resolveActiveMode({ type: 'enviando', phase: 'recebendo', error: 'x' }), 'error');
  assert.equal(resolveActiveMode({ type: 'baixando' }), 'download');
});
