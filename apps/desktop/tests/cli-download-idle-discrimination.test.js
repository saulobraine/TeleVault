'use strict';
/**
 * Discriminação determinística do watchdog no download CLI/headless
 * (runDownload em scripts/televault-cli.ts), molde
 * download-idle-discrimination.test.js (desktop). Fecha a cobertura do
 * regime byte-zero no caminho CLI: cli-hunt-vega-download-integrity
 * prova stall pós-1º-chunk; aqui provamos, por chunk sintético:
 *
 *  C-B0: zero chunks (silêncio desde o byte zero) -> EDLIDLE nomeado,
 *        destino intocado, sem resíduo .tmp.
 *  C-B1: exatamente 1 chunk e silêncio -> EDLIDLE nomeado.
 *  C-B2: exatamente 2 chunks e silêncio -> EDLIDLE nomeado.
 *  C-P:  progresso lento sustentado (< janela, total >> janela) ->
 *        completa intacto, publica via rename, size confere.
 *  C-V1: fonte entrega menos que o declarado e CONCLUI -> rejeita
 *        download-size-mismatch, destino intocado (VERIFY de total).
 *
 * Contrato do CLI (televault-cli.ts:1119-1122, :1124-1137): mesma
 * semântica do desktop — relógio arma antes do 1º chunk
 * (DOWNLOAD_IDLE_TIMEOUT_MS default, deps.downloadIdleTimeoutMs injeta),
 * cada chunk rearma, erro EDLIDLE nomeado, VERIFY written==partSize e
 * writtenTotal==node.size antes do rename.
 * TEMP+fakes only; storage fake async-generator sintético por chunk.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { executeCommand } = require('../scripts/televault-cli');

const IDLE_MS = 250;
const PAYLOAD = crypto.randomBytes(64 * 1024);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Fonte sintética: emite exatamente `emit` chunks de payload e cala. */
function fixedChunksStorage(emit) {
  return {
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile() { return { msgId: 42 }; },
    async *readRange(part, start) {
      const step = 16 * 1024;
      for (let i = 0; i < emit; i++) {
        yield PAYLOAD.subarray(start + i * step, start + (i + 1) * step);
      }
      await new Promise(() => {});
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
}

function makeDeps(dir, storage) {
  const deps = {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    probeLocalSafety: async () => 'safe-local',
    masterKey: null,
    tmpDir: dir,
    partSizeMib: 1,
    downloadIdleTimeoutMs: IDLE_MS,
    log: () => {},
  };
  deps.index.putFile('/data.bin', { size: PAYLOAD.length, parts: [{ msgId: 42, size: PAYLOAD.length }], mtime: 100 });
  return deps;
}

async function assertStallDies(t, emit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-dl-discrim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deps = makeDeps(dir, fixedChunksStorage(emit));
  const dst = path.join(dir, 'out.bin');
  fs.writeFileSync(dst, 'sentinel');
  const started = Date.now();
  await assert.rejects(
    () => Promise.race([
      executeCommand({ command: 'download', remotePath: '/data.bin', localPath: dst }, deps),
      sleep(IDLE_MS * 16).then(() => { throw new Error('watchdog nao disparou: download pendurado'); }),
    ]),
    (err) => err.code === 'EDLIDLE' && /sem progresso/.test(err.message || ''),
  );
  assert.ok(Date.now() - started < IDLE_MS * 16, 'bounded pelo idle injetado');
  assert.equal(fs.readFileSync(dst, 'utf8'), 'sentinel', `emit=${emit}: destino intocado`);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], `emit=${emit}: sem residuo`);
}

test('C-B0: silencio desde o byte zero (0 chunks) morre por EDLIDLE no CLI', async (t) => {
  await assertStallDies(t, 0);
});

test('C-B1: exatamente 1 chunk e silencio morre por EDLIDLE no CLI', async (t) => {
  await assertStallDies(t, 1);
});

test('C-B2: exatamente 2 chunks e silencio morrem por EDLIDLE no CLI', async (t) => {
  await assertStallDies(t, 2);
});

test('C-P: progresso lento sustentado completa e publica intacto', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-dl-slow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const step = 16 * 1024;
  const storage = {
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile() { return { msgId: 42 }; },
    async *readRange(part, start, end) {
      for (let off = start; off <= end; off += step) {
        await sleep(90);
        yield PAYLOAD.subarray(off, Math.min(off + step, end + 1));
      }
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
  const deps = makeDeps(dir, storage);
  const dst = path.join(dir, 'out.bin');
  const result = await executeCommand({ command: 'download', remotePath: '/data.bin', localPath: dst }, deps);
  assert.equal(result.size, PAYLOAD.length, 'size publicado confere com o indice');
  assert.deepEqual(fs.readFileSync(dst), PAYLOAD, 'bytes integros apos rename');
});

test('C-V1: fonte curta que conclui rejeita download-size-mismatch sem publicar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-dl-short-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storage = {
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile() { return { msgId: 42 }; },
    async *readRange(part, start) {
      yield PAYLOAD.subarray(start, start + 1024); // conclui entregando 1KiB de 64KiB
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
  const deps = makeDeps(dir, storage);
  const dst = path.join(dir, 'out.bin');
  fs.writeFileSync(dst, 'sentinel');
  await assert.rejects(
    () => executeCommand({ command: 'download', remotePath: '/data.bin', localPath: dst }, deps),
    (err) => err.code === 'download-size-mismatch' && /truncad/.test(err.message || ''),
  );
  assert.equal(fs.readFileSync(dst, 'utf8'), 'sentinel', 'destino intocado em truncamento');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'sem residuo');
});
