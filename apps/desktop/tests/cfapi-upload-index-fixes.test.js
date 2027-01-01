'use strict';

/**
 * Regression suite for the four Kestrel fixes:
 *   1) upload-bridge  — per-request timeout scales with contentLength; the source
 *                       ReadStream is destroyed on timeout/abort (no fd leak).
 *   2) index-backup   — deleteMessages([oldMsgId]) runs exactly once and only
 *                       AFTER upload + pin.
 *   3) findLatestIndex — a truncated (non-magic, incomplete JSON) buffer returns
 *                       null instead of throwing SyntaxError; an encrypted buffer
 *                       with no masterKey still returns { locked: true }.
 *   4) setInSyncState — error 0x80070178 is swallowed, never rejects.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');

const {
  CfApiRemoteBridge,
  requestTimeoutMs,
  MIN_TRANSFER_BPS,
} = require('../src/cfapi/upload-bridge');
const { TelegramStorage } = require('../src/telegram');
const { encryptIndexPayload, isEncryptedIndexPayload } = require('../src/crypto');

const GB = 1024 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 1) upload-bridge: timeout scaling + source stream destroyed on timeout/abort
// ---------------------------------------------------------------------------

test('fix 1: timeout escalona com contentLength (3GB >= 1500s) e 1MB cai no piso de 120s', () => {
  const floor = 120_000;
  assert.equal(requestTimeoutMs(undefined, 1 * 1024 * 1024), floor, '1MB deve usar o piso de 120s');
  assert.equal(requestTimeoutMs(undefined, 0), floor, 'contentLength 0 usa o piso');
  assert.equal(requestTimeoutMs(undefined, undefined), floor, 'sem contentLength usa o piso');

  const threeGb = 3 * GB;
  const t3 = requestTimeoutMs(undefined, threeGb);
  assert.ok(t3 >= 1_500_000, `3GB deve gerar >= 1500s, recebeu ${t3}ms`);
  // Exact contract: ceil(bytes / 2MiB-per-second) * 1000.
  assert.equal(t3, Math.ceil(threeGb / MIN_TRANSFER_BPS) * 1000);

  // An explicit configuredMs is honored as-is for a small body (the 120s floor is
  // the *default* base, not an absolute minimum); the body-scaled value wins only
  // when it is larger than the configured value.
  assert.equal(requestTimeoutMs(5_000, 1 * 1024 * 1024), 5_000, 'configured explícito vence para corpo pequeno');
  assert.equal(requestTimeoutMs(500_000, 1 * 1024 * 1024), 500_000, 'configured maior é preservado');
  assert.equal(requestTimeoutMs(200, threeGb), Math.ceil(threeGb / MIN_TRANSFER_BPS) * 1000, 'corpo grande eleva o configured pequeno');
});

test('fix 1: no timeout o ReadStream de origem é destruído (fd não vaza)', async () => {
  // A server that accepts the connection and never answers, so only the timer fires.
  const stuck = http.createServer(() => {});
  await new Promise((resolve) => stuck.listen(0, '127.0.0.1', resolve));
  const { port } = stuck.address();

  let destroyCalls = 0;
  let emitted = 0;
  // Emit 2 chunks so progressTap arms idleTimer (tapChunks >= 2), then stall.
  const source = new Readable({
    read() {
      if (emitted < 2) {
        emitted += 1;
        this.push(Buffer.alloc(16, emitted));
      }
    },
  });
  const originalDestroy = source.destroy.bind(source);
  source.destroy = (...args) => { destroyCalls += 1; return originalDestroy(...args); };

  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    idleTimeoutMs: 200,
    backstopMs: 5_000,
  });

  let error = null;
  try {
    await bridge.uploadFile('C:\\Sync\\big.bin', {
      openStream: async () => ({ size: 1000, stream: source }),
    });
  } catch (e) {
    error = e;
  } finally {
    stuck.closeAllConnections();
    await new Promise((resolve) => stuck.close(resolve));
  }

  assert.ok(error, 'upload deve falhar por idle timeout');
  assert.match(String(error.message), /tempo esgotado/i);
  assert.ok(destroyCalls >= 1, 'o stream de origem deve ser destruído no timeout');
  assert.equal(source.destroyed, true, 'o stream de origem deve ficar destruído');
});

test('fix 1: antes do 2o chunk o backstopMs encerra o PUT travado e destrói o stream', async () => {
  const stuck = http.createServer(() => {});
  await new Promise((resolve) => stuck.listen(0, '127.0.0.1', resolve));
  const { port } = stuck.address();

  let destroyCalls = 0;
  const source = new Readable({ read() {} });
  const originalDestroy = source.destroy.bind(source);
  source.destroy = (...args) => { destroyCalls += 1; return originalDestroy(...args); };

  const bridge = new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    idleTimeoutMs: 5_000,
    backstopMs: 300,
  });

  let error = null;
  try {
    await bridge.uploadFile('C:\\Sync\\stalled-prebyte.bin', {
      openStream: async () => ({ size: 1000, stream: source }),
    });
  } catch (e) {
    error = e;
  } finally {
    stuck.closeAllConnections();
    await new Promise((resolve) => stuck.close(resolve));
  }

  assert.ok(error, 'upload pré-chunk deve falhar pelo backstop');
  assert.match(String(error.message), /limite total/i);
  assert.ok(destroyCalls >= 1, 'o stream de origem deve ser destruído no backstop');
  assert.equal(source.destroyed, true, 'o stream de origem deve ficar destruído');
});

// ---------------------------------------------------------------------------
// 2) index-backup: deleteMessages([oldMsgId]) uma vez, APÓS upload+pin
// ---------------------------------------------------------------------------

test('fix 2: backupIndex faz upload+pin antes de deleteMessages([oldMsgId]) e só 1x', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-idx-backup-'));
  const events = [];
  const deletedArgs = [];

  const storage = Object.create(TelegramStorage.prototype);
  storage.peer = { id: 1 };
  storage.client = {
    invoke: async () => { events.push('pin'); return {}; },
  };
  storage.uploadFile = async () => { events.push('upload'); return { msgId: 700 }; };
  storage.deleteMessages = async (ids) => { events.push('delete'); deletedArgs.push(ids); };

  const oldMsgId = 690;
  const json = { rev: 42, files: {} }; // no meta.vault -> plaintext path, no masterKey needed

  try {
    const msgId = await TelegramStorage.prototype.backupIndex.call(
      storage, json, tmpDir, null, oldMsgId,
    );
    assert.equal(msgId, 700);

    assert.deepEqual(events, ['upload', 'pin', 'delete'], 'ordem deve ser upload, pin, delete');
    assert.equal(deletedArgs.length, 1, 'deleteMessages deve ser chamado exatamente 1x');
    assert.deepEqual(deletedArgs[0], [oldMsgId], 'deve deletar o oldMsgId antigo');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fix 2: sem oldMsgId nenhum delete é emitido (primeira publicação)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-idx-backup2-'));
  const events = [];
  const storage = Object.create(TelegramStorage.prototype);
  storage.peer = { id: 1 };
  storage.client = { invoke: async () => { events.push('pin'); return {}; } };
  storage.uploadFile = async () => { events.push('upload'); return { msgId: 701 }; };
  storage.deleteMessages = async () => { events.push('delete'); };

  try {
    await TelegramStorage.prototype.backupIndex.call(storage, { rev: 1, files: {} }, tmpDir, null, null);
    assert.deepEqual(events, ['upload', 'pin'], 'sem oldMsgId não deve haver delete');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fix 2: backupIndex pode adiar a remoção do índice anterior até a confirmação externa', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-idx-backup-defer-'));
  const events = [];
  const storage = Object.create(TelegramStorage.prototype);
  storage.peer = { id: 1 };
  storage.client = { invoke: async () => { events.push('pin'); return {}; } };
  storage.uploadFile = async () => { events.push('upload'); return { msgId: 702 }; };
  storage.deleteMessages = async () => { events.push('delete'); };
  try {
    const msgId = await TelegramStorage.prototype.backupIndex.call(
      storage, { rev: 2, files: {} }, tmpDir, null, 690, { deferPreviousDelete: true },
    );
    assert.equal(msgId, 702);
    assert.deepEqual(events, ['upload', 'pin'], 'o índice anterior permanece até o chamador confirmar a publicação');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3) findLatestIndex: buffer truncado -> null (sem SyntaxError); cifrado sem key -> locked
// ---------------------------------------------------------------------------

function indexStorage(messageText, downloadBuf) {
  const storage = Object.create(TelegramStorage.prototype);
  storage.peer = { id: 1 };
  storage._findLatestIndexMessage = async () => ({ id: 500, message: messageText });
  let downloads = 0;
  storage.client = {
    downloadMedia: async () => { downloads += 1; return downloadBuf; },
  };
  return { storage, downloads: () => downloads };
}

test('fix 3: buffer truncado (JSON incompleto, sem magic) retorna null, não lança', async () => {
  // No encrypted-index magic, and invalid JSON -> parse must fail every attempt.
  const truncated = Buffer.from('{"rev":1,"files":{"a":', 'utf8');
  assert.equal(isEncryptedIndexPayload(truncated), false, 'fixture não deve ter magic cifrado');

  const { storage, downloads } = indexStorage('índice rev 1', truncated);
  let result;
  // Must resolve, never reject with SyntaxError.
  result = await TelegramStorage.prototype.findLatestIndex.call(storage, null, null);
  assert.equal(result, null, 'payload ilegível deve degradar para null');
  assert.equal(downloads(), 2, 'deve tentar baixar 2x antes de desistir');
});

test('fix 3: buffer cifrado sem masterKey ainda retorna { locked: true }', async () => {
  const key = Buffer.alloc(32, 7);
  const encrypted = encryptIndexPayload(key, { rev: 9, files: {} });
  assert.equal(isEncryptedIndexPayload(encrypted), true);

  const { storage } = indexStorage('índice cifrado', encrypted);
  const result = await TelegramStorage.prototype.findLatestIndex.call(storage, null, null);
  assert.ok(result, 'cifrado sem key deve retornar um resultado');
  assert.equal(result.locked, true, 'deve sinalizar locked');
  assert.equal(result.msgId, 500);
  assert.ok(Buffer.isBuffer(result.rawBuf), 'deve devolver o buffer cifrado para destravar');
});

test('fix 3: findLatestIndex recupera o ID conhecido quando a busca por nome omite o índice', async () => {
  const storage = Object.create(TelegramStorage.prototype);
  storage.peer = { id: 1 };
  storage._findLatestIndexMessage = async () => null;
  const known = {
    id: 500,
    message: 'índice rev 9',
    media: { document: { attributes: [{ fileName: 'televault-index.bin' }] } },
  };
  storage.client = {
    async getMessages(_peer, options) {
      assert.deepEqual(options, { ids: [500] }, 'consulta o identificador exato salvo no checkpoint');
      return [known];
    },
  };
  const result = await TelegramStorage.prototype.findLatestIndex.call(storage, 500, null);
  assert.deepEqual(result, { msgId: 500, same: true }, 'mensagem conhecida e validada pelo nome do índice');
});

test('fix 3: índice encontrado abaixo do checkpoint não é aceito quando o ID conhecido sumiu', async () => {
  const { storage } = indexStorage('índice rev 8', Buffer.from('{"rev":8,"files":{}}', 'utf8'));
  storage._findLatestIndexMessage = async () => ({
    id: 499,
    message: 'índice rev 8',
    media: { document: { attributes: [{ fileName: 'televault-index.bin' }] } },
  });
  storage.client.getMessages = async () => [];
  const result = await TelegramStorage.prototype.findLatestIndex.call(storage, 500, null);
  assert.equal(result, null, 'não pode devolver o índice antigo como se fosse o checkpoint atual');
});

// ---------------------------------------------------------------------------
// 4) setInSyncState: 0x80070178 engolido, outros erros propagam
// ---------------------------------------------------------------------------

function stateBridge(sendImpl) {
  return new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    send: sendImpl,
    log: () => {},
  });
}

test('fix 4: setInSyncState engole o erro 0x80070178 (não rejeita)', async () => {
  const bridge = stateBridge(async () => {
    throw new Error('CfSetInSyncState falhou: ERROR_NOT_A_CLOUD_FILE (0x80070178)');
  });
  await assert.doesNotReject(() => bridge.setInSyncState('C:\\Sync\\a.txt', 1));
});

test('fix 4: variantes textuais do erro "não é placeholder" também são engolidas', async () => {
  for (const message of ['o arquivo não é um placeholder', 'path is not a cloud file']) {
    const bridge = stateBridge(async () => { throw new Error(message); });
    await assert.doesNotReject(() => bridge.setInSyncState('C:\\Sync\\b.txt', 2), `mensagem: ${message}`);
  }
});

test('fix 4: erro não relacionado a 0x80070178 ainda propaga', async () => {
  const bridge = stateBridge(async () => { throw new Error('sidecar offline: socket hang up'); });
  await assert.rejects(() => bridge.setInSyncState('C:\\Sync\\c.txt', 1), /socket hang up/);
});
