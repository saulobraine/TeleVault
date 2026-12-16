'use strict';
// H2 (crosscheck Onyx): runDownload publica via rename o que readRange
// entregou, sem VERIFY de total. Se readRange entregar menos que partSize
// (truncamento silencioso da fonte), o destino vira arquivo truncado e
// DownloadResult.size mente (= node.size). Contrato: total escrito !=
// esperado -> erro explícito, destino intocado, sem resíduo .tmp.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { UploadCheckpointStore } = require('../src/webdav/upload-checkpoint');
const { executeCommand } = require('../scripts/televault-cli');

function truncatedStorage(payload) {
  return {
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile() { return { msgId: 42 }; },
    async *readRange(part, start, end) {
      // Entrega só a metade do intervalo pedido: truncamento silencioso.
      const half = Math.floor((end - start + 1) / 2);
      yield payload.subarray(start, start + half);
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
}

function baseDeps(dir, storage) {
  return {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    probeLocalSafety: async () => 'safe-local',
    masterKey: null,
    tmpDir: dir,
    partSizeMib: 1,
    log: () => {},
  };
}

const { writeChunksWithBackpressure } = require('../scripts/televault-cli');

test('H3: erro de escrita durante o drain rejeita (nao vira uncaughtException)', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-dl-h3-'));
  try {
    const file = path.join(dir, 'nope', 'x.bin'); // dir inexistente: open falha lazy
    const bad = fs.createWriteStream(file);
    async function* gen() {
      yield Buffer.alloc(2048);
      yield Buffer.alloc(2048);
      yield Buffer.alloc(2048);
    }
    await assert.rejects(
      () => writeChunksWithBackpressure(bad, gen()),
      (err) => err.code === 'ENOENT',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function silentStorage(payload) {
  return {
    peer: { channelId: 1n, accessHash: 2n },
    client: { async invoke() { return { updates: [] }; } },
    async ensureChannel() { return { id: '1', hash: '2', created: false }; },
    async uploadFile() { return { msgId: 42 }; },
    async *readRange(part, start, end) {
      yield payload.subarray(start, start + 16);
      // Cala para sempre depois do primeiro chunk (TTL do processo é o teste).
      await new Promise(() => {});
    },
    async deleteMessages() {},
    async backupIndex() { return 9001; },
  };
}

test('download silencioso: idle watchdog rejeita EDLIDLE em vez de pendurar', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-dl-silent-'));
  const payload = crypto.randomBytes(4096);
  const deps = baseDeps(dir, silentStorage(payload));
  deps.downloadIdleTimeoutMs = 300;
  try {
    deps.index.putFile('/data.bin', {
      size: payload.length,
      parts: [{ msgId: 42, size: payload.length }],
      mtime: 100,
    });
    const dst = path.join(dir, 'out.bin');
    fs.writeFileSync(dst, 'sentinel');
    await assert.rejects(
      () => executeCommand({ command: 'download', remotePath: '/data.bin', localPath: dst }, deps),
      (err) => err.code === 'EDLIDLE' && /sem progresso/.test(err.message || ''),
    );
    assert.equal(fs.readFileSync(dst, 'utf8'), 'sentinel', 'destino intocado após idle timeout');
    const residue = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(residue, [], 'sem resíduo .tmp após idle timeout');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download truncado: rejeita sem publicar, destino intocado e sem residuo', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-dl-trunc-'));
  const payload = crypto.randomBytes(4096);
  const deps = baseDeps(dir, truncatedStorage(payload));
  try {
    deps.index.putFile('/data.bin', {
      size: payload.length,
      parts: [{ msgId: 42, size: payload.length }],
      mtime: 100,
    });
    const dst = path.join(dir, 'out.bin');
    fs.writeFileSync(dst, 'sentinel');
    await assert.rejects(
      () => executeCommand({ command: 'download', remotePath: '/data.bin', localPath: dst }, deps),
      (err) => /truncad|esperado|written/i.test(err.message || '') && err.code === 'download-size-mismatch',
    );
    assert.equal(fs.readFileSync(dst, 'utf8'), 'sentinel', 'destino não pode ser tocado em download truncado');
    const residue = fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(residue, [], 'sem resíduo .tmp após rejeição');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
