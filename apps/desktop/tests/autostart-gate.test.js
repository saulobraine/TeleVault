'use strict';

// Contrato do gate de auto-start: so o booleano true liga (qualquer outro
// valor desliga) — era o wrapper IPC handleAutoStartApply; com a remocao
// dos canais mortos autoStartState/autoStartApply (2026-12-11,
// Fiscalizacao-CanaisIPC), o gate migrou para AutoStartService.apply, dono
// do comportamento. Nenhum assert afrouxado: 'false' -> [false], true ->
// [true], undefined -> [false]. Fake de plataforma: _applyWin32/_applyLinux
// substituidos pela captura, zero registro real tocado.

const test = require('node:test');
const assert = require('node:assert/strict');
const { AutoStartService } = require('../src/main/auto-start-service');

function makeService() {
  const calls = [];
  const service = Object.create(AutoStartService.prototype);
  service._applyWin32 = (enabled) => { calls.push(enabled); return { ok: true }; };
  service._applyLinux = (enabled) => { calls.push(enabled); return { ok: true }; };
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    service._applyWin32 = service._applyLinux;
  }
  return { calls, service };
}

test("enabled string 'false' não liga o auto-start", async () => {
  const { calls, service } = makeService();
  await service.apply('false');
  assert.deepEqual(calls, [false]);
});

test('enabled true liga o auto-start', async () => {
  const { calls, service } = makeService();
  await service.apply(true);
  assert.deepEqual(calls, [true]);
});

test('enabled ausente não liga o auto-start', async () => {
  const { calls, service } = makeService();
  await service.apply(undefined);
  assert.deepEqual(calls, [false]);
});
