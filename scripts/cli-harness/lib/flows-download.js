'use strict';
// Download Range flows: real entrypoint executeCommand('download') over a
// real IndexStore (TEMP indice.json) with a fake storage whose readRange
// records every (start,end) window and yields the exact slice. The tamper
// case fails mid-range and must preserve a pre-existing destination.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadDesktopModule, sleep } = require('./paths');
const { patternedBytes } = require('./fakes');

const { IndexStore } = loadDesktopModule('src/index-store');
const { executeCommand } = loadDesktopModule('scripts/televault-cli');

const MIB = 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

function makeRangeStorage(messages, options = {}) {
  const readRangeCalls = [];
  const storage = {
    peer: { channelId: 1n, accessHash: 2n },
    client: {
      async invoke() { return { updates: [] }; },
    },
    async ensureChannel() { return { id: '1', hash: '2' }; },
    async uploadFile() { throw new Error('upload nao usado neste fluxo'); },
    async deleteMessages() {},
    async backupIndex() { return 1; },
    async *readRange(part, start, end, cryptoCtx) {
      readRangeCalls.push({
        msgId: part.msgId, start, end, hasCryptoCtx: cryptoCtx !== null && cryptoCtx !== undefined,
      });
      const raw = messages.get(part.msgId);
      assert.ok(raw && Buffer.isBuffer(raw), 'mensagem ' + part.msgId + ' ausente no fake');
      const slice = raw.subarray(start, end + 1);
      if (options.throwAfterBytes !== undefined && slice.length > options.throwAfterBytes) {
        yield slice.subarray(0, options.throwAfterBytes);
        throw new Error('range-boom');
      }
      for (let offset = 0; offset < slice.length; offset += CHUNK_BYTES) {
        yield slice.subarray(offset, Math.min(slice.length, offset + CHUNK_BYTES));
      }
    },
  };
  return { storage, readRangeCalls };
}

function seedIndex(dir, parts, totalSize) {
  const index = new IndexStore(path.join(dir, 'indice.json'));
  index.mkdirp('/harness', true);
  index.putFile('/harness/blob.bin', {
    size: totalSize,
    parts,
    mtime: 1700000000000,
  });
  if (typeof index.saveNow === 'function') index.saveNow();
  return index;
}

function tmpResidue(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp'));
}

async function runDownloadRange(ctx) {
  const dir = path.join(ctx.tempRoot, 'download-range');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const partSizes = [MIB, MIB, 512 * 1024 + 7];
  const original = patternedBytes(partSizes.reduce((sum, size) => sum + size, 0));
  const messages = new Map();
  const parts = [];
  let offset = 0;
  partSizes.forEach((size, index) => {
    const msgId = 7000 + index;
    messages.set(msgId, original.subarray(offset, offset + size));
    parts.push({ msgId, size });
    offset += size;
  });
  const { storage, readRangeCalls } = makeRangeStorage(messages);
  const index = seedIndex(dir, parts, original.length);
  const destination = path.join(outDir, 'blob.bin');
  const result = await executeCommand(
    { command: 'download', remotePath: '/harness/blob.bin', localPath: destination },
    { storage, index, masterKey: null, tmpDir: dir, checkpointStore: null, log: () => {} },
  );
  assert.equal(result.size, original.length);
  assert.equal(fs.readFileSync(destination).compare(original), 0, 'download deve reproduzir os bytes originais');
  assert.deepEqual(
    readRangeCalls.map((call) => [call.msgId, call.start, call.end]),
    parts.map((part) => [part.msgId, 0, part.size - 1]),
    'cada parte deve ser lida uma vez com a janela [0, size-1]',
  );
  assert.ok(readRangeCalls.every((call) => call.hasCryptoCtx === false));
  assert.deepEqual(tmpResidue(outDir), [], 'sucesso nao pode deixar .tmp');
  return {
    name: 'download-range',
    status: 'PASS',
    counts: {
      bytes: original.length,
      parts: parts.length,
      ranges: readRangeCalls.length,
      chunkBytes: CHUNK_BYTES,
      tmpResidue: 0,
    },
  };
}

async function runDownloadTamper(ctx) {
  const dir = path.join(ctx.tempRoot, 'download-tamper');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const destination = path.join(outDir, 'blob.bin');
  fs.writeFileSync(destination, 'ORIGINAL-CONTENT');
  const partSize = 256 * 1024;
  const messages = new Map([[7100, patternedBytes(partSize)]]);
  const { storage } = makeRangeStorage(messages, { throwAfterBytes: 100 });
  const index = seedIndex(dir, [{ msgId: 7100, size: partSize }], partSize);
  let error = null;
  try {
    await executeCommand(
      { command: 'download', remotePath: '/harness/blob.bin', localPath: destination },
      { storage, index, masterKey: null, tmpDir: dir, checkpointStore: null, log: () => {} },
    );
  } catch (caught) {
    error = caught;
  }
  assert.ok(error && /range-boom/.test(error.message), 'falha no range deve propagar');
  assert.equal(
    fs.readFileSync(destination, 'utf8'),
    'ORIGINAL-CONTENT',
    'destino pre-existente nunca pode ser meio sobrescrito',
  );
  // runDownload destroys the stream and unlinks the tmp file; on Windows the
  // unlink can race the pending write (Vektor defect DEFECT-DOWNLOAD-TMP-
  // RESIDUE, intermittent). Sample IMMEDIATELY (what cli-qa-upload asserts)
  // and again after a settle window; either observation counts, no washing.
  const residueNow = tmpResidue(outDir);
  await sleep(150);
  const residueAfterSettle = tmpResidue(outDir);
  const residue = [...new Set([...residueNow, ...residueAfterSettle])];
  const counts = {
    destPreserved: true,
    tmpResidueImmediate: residueNow.length,
    tmpResidueAfterSettleMs150: residueAfterSettle.length,
    residueNames: residue,
  };
  if (residue.length > 0) {
    return {
      name: 'download-tamper',
      status: 'FAIL-EXPECTED',
      defect: 'DEFECT-DOWNLOAD-TMP-RESIDUE',
      detail: 'residuo .tmp apos falha de range: ' + residue.join(', '),
      counts,
    };
  }
  return { name: 'download-tamper', status: 'PASS', counts };
}

module.exports = { runDownloadRange, runDownloadTamper };
