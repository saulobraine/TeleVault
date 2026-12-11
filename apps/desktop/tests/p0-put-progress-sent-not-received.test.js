'use strict';
// Regressão histórica do % do upload (dev.31 marca 100% com ~5-10% enviado):
// na fase 1 (receber+cifrar, segundos) o tracker compartilhado sobe a
// totalPlain (100%); na fase 2 o set(sentBefore+frac*enc) é monotonicamente
// ignorado pelo tracker.set (done já está no teto). Correção: durante o
// envio, done = bytes CIFRADOS confirmados ao Telegram (sent), e antes do
// envio done fica no teto de preparação (<=10% nomeado) — nunca 100% antes
// do commit. O % restaurado sobe por parte enviada, contínuo.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('%: fase1 instantanea + fase2 lenta expoem sent (<100 ate commit; 100 so no fim)', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-pct-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();

  // Storage fake: parte 0 rápida, partes 1..2 lentas (janela de observação).
  let nextMsgId = 1;
  const storage = {
    async uploadFile(localPath, displayName, _c, onProgress, _r, isCancelled, waitIfPaused) {
      if (waitIfPaused) await waitIfPaused();
      if (isCancelled && isCancelled()) throw Object.assign(new Error('cancel'), { code: 'ECONNABORTED' });
      const isP0 = /\.p0\.bin$/.test(displayName || '');
      await sleep(isP0 ? 10 : 700);
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      return { msgId: nextMsgId++, size: data.length };
    },
    async deleteMessages() {},
  };

  const logs = [];
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x66), getVaultEpoch: () => 1, getPartSizeMib: () => 1,
    log: (...a) => logs.push(a.join(' ')),
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const file = path.join(root, 'pct.bin');
  fs.writeFileSync(file, crypto.randomBytes(3 * 1024 * 1024)); // 3 partes de 1MiB

  const bridge = new CfApiRemoteBridge({
    syncRootPath: root, baseUrl: `http://127.0.0.1:${port}`, token: 'tok',
    send: async () => ({ ok: true }), log: () => {}, idleTimeoutMs: 5000, backstopMs: 30000,
  });

  const samples = [];
  const sampler = setInterval(() => {
    for (const item of srv.active.values()) {
      // Pós-rebase apenas: partsState só é inicializado em uploadEncryptedParts,
      // junto da conversão p/ enviando + rebaseTrackerToSent. Amostras antes
      // disso pescam a janela fase1-estourada/pre-rebase (done=total, partsDone=0)
      // — flake ~1/3 apontado pelo Watchtower (Review-P1Downloads).
      if (item && item.type === 'enviando' && Array.isArray(item.partsState) && item.partsState.length > 0) {
        samples.push({
          done: item.done, total: item.total,
          pct: item.total > 0 ? Math.round((item.done / item.total) * 100) : 0,
          partsDone: item.partsState.filter((p) => p.status === 'done').length,
        });
      }
    }
  }, 40);
  t.after(() => clearInterval(sampler));

  const result = await bridge.uploadFile(file);
  await sleep(60);
  clearInterval(sampler);

  // OBRIGATÓRIO: durante a fase 2 lenta, % < 100 até o commit.
  const duringSend = samples.filter((s) => s.partsDone < 3);
  assert.ok(duringSend.length > 0, `sem amostras durante envio: ${JSON.stringify(samples)}`);
  const maxDuring = Math.max(...duringSend.map((s) => s.pct));
  assert.ok(maxDuring < 100, `% mentiu 100% durante envio (partes<3): max=${maxDuring} amostras=${JSON.stringify(duringSend.slice(0, 8))}`);
  // E o % deve SUBIR com o envio (parte 0 concluída ~33%).
  const afterP0 = duringSend.filter((s) => s.partsDone >= 1);
  assert.ok(afterP0.length > 0 && Math.max(...afterP0.map((s) => s.pct)) >= 25,
    `progresso nao subiu apos p0: ${JSON.stringify(afterP0.slice(0, 5))}`);
  assert.ok(result.fileId);
});

test('%: na fase 1 (recebendo), done nunca passa do teto de preparacao (10%)', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-pct2-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  const idx = new IndexStore(path.join(dir, 'indice.json'));
  idx.load();
  const storage = {
    async uploadFile(localPath, _d, _c, onProgress) {
      const data = await fsp.readFile(localPath);
      if (onProgress) onProgress(1);
      return { msgId: 77, size: data.length };
    },
    async deleteMessages() {},
  };
  const srv = new DriveServer({
    index: idx, storage, tmpDir: path.join(dir, 'tmp'), token: 'tok',
    getMasterKey: () => Buffer.alloc(32, 0x67), getVaultEpoch: () => 1, getPartSizeMib: () => 1,
  });
  const port = await srv.start(0);
  t.after(async () => { await srv.close(); });

  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const file = path.join(root, 'pct2.bin');
  const total = 64 * 1024;
  fs.writeFileSync(file, crypto.randomBytes(total));

  const bridge = new CfApiRemoteBridge({
    syncRootPath: root, baseUrl: `http://127.0.0.1:${port}`, token: 'tok',
    send: async () => ({ ok: true }), log: () => {}, idleTimeoutMs: 5000, backstopMs: 30000,
  });

  const samples = [];
  const sampler = setInterval(() => {
    for (const item of srv.active.values()) {
      if (item && (item.type === 'recebendo' || item.type === 'enviando')) {
        samples.push({ type: item.type, done: item.done, total: item.total });
      }
    }
  }, 5);
  t.after(() => clearInterval(sampler));

  await bridge.uploadFile(file);
  clearInterval(sampler);

  const receiving = samples.filter((s) => s.type === 'recebendo');
  for (const s of receiving) {
    const pct = s.total > 0 ? (s.done / s.total) * 100 : 0;
    assert.ok(pct <= 10.01, `fase1 expoe ${pct}% > teto de preparacao 10%: ${JSON.stringify(s)}`);
  }
});
