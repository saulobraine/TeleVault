'use strict';
// P4 (direct): uploadEncryptedParts chamado SEM state.uploadTracker mas com
// o tracker REAL da fase 1 (recvAt, phase='recebendo') reusado via _track
// fake que devolve o MESMO objeto — caminho de teste/legado (cli-audit-*
// chama a funcao direto). O delete de aaedee9 so roda no ramo
// `if (state.uploadTracker)`; aqui o tracker reusado carrega phase stale
// para a fase 2 inteira.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { uploadEncryptedParts } = require('../src/webdav/put-upload');
const { UploadPool } = require('../src/webdav/upload-pool');
const { createTracker } = require('../src/webdav/tracker');
const { projectVisibleActivity } = require('../src/engine/telemetry-collector');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('direto sem uploadTracker: tracker reusado com phase=recebendo nao projeta stale na fase 2', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p4dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const active = new Map();
  // Tracker REAL da fase 1, como put.ts o cria e marca.
  const phase1 = createTracker(active, () => {}, 'enviando', 'doc.bin', 32, '/doc.bin');
  phase1.phase = 'recebendo';

  const ctx = {
    active,
    storage: {
      async uploadFile(filePath, _n, _c, onProgress) {
        await sleep(120);
        if (onProgress) onProgress(1);
        return { msgId: 9001, size: 16 };
      },
      async deleteMessages() {},
    },
    tmpDir: path.join(dir, 'tmp'),
    checkpointDir: path.join(dir, 'checkpoints'),
    hooks: {},
    uploads: new UploadPool(2, () => {}),
    log() {},
    onActivity() {},
    getMasterKey: () => Buffer.alloc(32, 7),
    getVaultEpoch: () => 1,
    _tmpInUse: new Set(),
    // Fake _track que REUSA o tracker da fase 1 (identidade preservada):
    _track() { return phase1; },
    _untrack(tr) { active.delete(tr.id); },
    registerTransferControl() {},
  };

  const partsMeta = [];
  for (let i = 0; i < 2; i++) {
    const filePath = path.join(dir, `part${i}.bin`);
    fs.writeFileSync(filePath, Buffer.alloc(16, i + 1));
    partsMeta.push({ filePath, stream: null, enc: null, partIndex: i, plainSize: 16, encSize: 16 });
  }
  const state = {
    fileId: 'file-1', fileKey: Buffer.alloc(32, 3),
    wrappedKey: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
    startEpoch: 1, partSizeMib: 20, contentSha256: 'a'.repeat(64), tmpId: 't1',
    partsMeta, uploadedParts: [], ref: null, totalPlain: 32, totalEnc: 32,
    cur: null, nextPartIndex: 2, ends: [],
    recvAt: phase1,
    uploadTracker: undefined, // <- caminho sob investigacao
  };
  const isCancelled = Object.assign(() => false, { onCancel: null, cancel: () => {} });

  const ticks = [];
  const sampler = setInterval(() => {
    for (const item of projectVisibleActivity(ctx, null)) {
      ticks.push({ phase: item.phase || null, parts: (item.partsState || []).map((p) => p.status[0]).join('') });
    }
  }, 20);
  t.after(() => clearInterval(sampler));

  await uploadEncryptedParts(ctx, '/doc.bin', state, isCancelled);
  clearInterval(sampler);

  const stale = ticks.filter((tk) => tk.phase === 'recebendo' && tk.parts && /d|u/.test(tk.parts));
  assert.equal(stale.length, 0, `phase stale coexistindo com envio real: ${JSON.stringify(stale.slice(0, 3))} ticks=${JSON.stringify(ticks.slice(0, 8))}`);
});
