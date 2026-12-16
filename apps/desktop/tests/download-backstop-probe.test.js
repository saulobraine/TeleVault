'use strict';
/**
 * PROVA do comportamento atual (R1): fonte que progride 1 chunk mínimo por
 * janela (sempre < idle) e NUNCA conclui — o idle rearma para sempre,
 * nenhum teto total encerra. Custo medido: sessão/resposta presa, tracker
 * em server.active, slot de download ocupado, bytes escritos sem destino.
 * Limitada no tempo pela sonda do teste (o produto não limita).
 * TEMP+fakes only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');

const IDLE_MS = 200;
const TINY = Buffer.alloc(64, 0x62);
const SIZE = 1024 * 1024;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function dripSource() {
  return (async function* () {
    for (;;) {
      await sleep(IDLE_MS / 2);
      yield TINY;
    }
  })();
}

test('PROBE R1: drip infinito nunca termina por nenhum relogio do produto', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dl-drip-'));
  const index = new IndexStore(path.join(dir, 'i.json'));
  index.putFile('/drip.bin', { size: SIZE, parts: [{ msgId: 9, size: SIZE }], fileId: 'f1', wrappedKey: null, mtime: Date.now() });
  const storage = { readRange: () => dripSource(), async uploadFile() { return { msgId: 5, size: 1 }; }, async deleteMessages() {} };
  const logs = [];
  const completed = [];
  const server = new DriveServer({
    index, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    downloadIdleTimeoutMs: IDLE_MS,
    getMasterKey: () => Buffer.alloc(32, 9), getVaultEpoch: () => 1,
    onTransferComplete: (ev) => completed.push(ev),
    log: (...a) => logs.push(a.join(' ')),
  });
  const port = await server.start(0);
  t.after(async () => { await server.close(true).catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });

  let received = 0;
  let ended = false;
  let errored = null;
  const req = http.get({ host: '127.0.0.1', port, path: '/drip.bin', headers: { Authorization: 'Bearer tok' } }, (res) => {
    res.on('data', (c) => { received += c.length; });
    res.on('end', () => { ended = true; });
    res.on('error', (e) => { errored = e; });
  });
  req.on('error', (e) => { errored = e; });
  req.setTimeout(0);

  // 10 janelas de idle observadas: sob o contrato atual, nada encerra.
  await sleep(IDLE_MS * 10);
  const tracker = [...server.active.values()].find((a) => a.path === '/drip.bin');
  t.diagnostic(`pos-10-janelas: received=${received} ended=${ended} error=${errored} tracker=${tracker ? 'path=' + tracker.path + ' done=' + tracker.done + ' paused=' + tracker.paused : 'none'} completed=${completed.length} logsIdle=${logs.filter((l) => /idle/.test(l)).length}`);
  assert.equal(ended, false, 'nunca conclui');
  assert.equal(errored, null, 'nenhum erro nomeado pelo produto');
  assert.ok(received > 0, 'byte a byte a fonte progride e o idle rearma');
  assert.ok(tracker, 'sessao presa: tracker segue em server.active');
  assert.equal(completed.length, 0, 'sem conclusao fantasma');

  req.destroy();
});