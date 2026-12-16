'use strict';
// Fase 4, H6: PUT ativo sem progresso por >3s era indistinguível de idle —
// tickActivity zerava speedBps e a projeção para a UI não expunha a causa.
// Correção mínima (telemetria/estado, sem tocar semântica de UI):
// projectVisibleActivity deriva `stalled: true` quando o item está ativo
// (enviando/baixando, !queued, !paused) e sem mudança de progresso há
// mais de 3s (_changedAt). Pausado/fila/idle nunca ganham a flag. Campo
// aditivo/retrocompatível: consumidores atuais ignoram.
const test = require('node:test');
const assert = require('node:assert/strict');

const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

function serverWith(items) {
  return { active: new Map(items.map((i) => [i.id, i])) };
}

function item(overrides) {
  return {
    id: 't1',
    type: 'enviando',
    name: 'arquivo.bin',
    path: '/arquivo.bin',
    done: 1000,
    total: 10000,
    started: Date.now(),
    speedBps: 0,
    _changedAt: Date.now(),
    ...overrides,
  };
}

test('H6: PUT ativo sem progresso ha >3s expoe stalled=true', () => {
  const now = Date.now();
  const out = projectVisibleActivity(serverWith([item({ _changedAt: now - 4000 })]), null);
  assert.equal(out.length, 1);
  assert.equal(out[0].stalled, true);
});

test('H6: PUT ativo com progresso recente nao expoe stalled', () => {
  const out = projectVisibleActivity(serverWith([item({ _changedAt: Date.now() })]), null);
  assert.equal(out[0].stalled, undefined);
});

test('H6: pausado nunca e stalled (idle intencional)', () => {
  const now = Date.now();
  const out = projectVisibleActivity(serverWith([item({ _changedAt: now - 9000, paused: true })]), null);
  assert.equal(out[0].stalled, undefined);
  assert.equal(out[0].paused, true);
});

test('H6: na fila (queued) nunca e stalled', () => {
  const now = Date.now();
  const out = projectVisibleActivity(serverWith([item({ _changedAt: now - 9000, queued: true })]), null);
  assert.equal(out[0].stalled, undefined);
});

test('H6: download ativo sem progresso tambem expoe stalled', () => {
  const now = Date.now();
  const out = projectVisibleActivity(serverWith([item({ type: 'baixando', name: 'video.mp4', done: 9 * 1024 * 1024, _changedAt: now - 5000 })]), null);
  assert.equal(out[0].stalled, true);
});
