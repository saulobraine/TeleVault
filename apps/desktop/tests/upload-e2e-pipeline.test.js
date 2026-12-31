'use strict';
// Tier 1 headless E2E upload pipeline test: deterministic, always runs in CI,
// zero Telegram network and zero televault-cfapi.exe sidecar required.
// Chains real app components:
//   CfApiSyncBridge -> CfApiRemoteBridge -> DriveServer (loopback HTTP)
//   -> MemoryTelegram (in-memory transport) -> IndexStore -> setInSyncState mock
//   (strictly validating safe relative paths like vendor/televault-cfapi/src/placeholders.rs).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { DriveServer } = require(path.join(ROOT, 'src/webdav.js'));
const { IndexStore } = require(path.join(ROOT, 'src/index-store.js'));
const { CfApiRemoteBridge } = require(path.join(ROOT, 'src/cfapi/upload-bridge.js'));
const { CfApiSyncBridge } = require(path.join(ROOT, 'src/cfapi/sync-bridge.js'));
const {
  SyncStateTracker,
  CF_IN_SYNC_STATE,
  toCfInSyncState,
} = require(path.join(ROOT, 'src/cfapi/sync-state.js'));

const MASTER_KEY = crypto.randomBytes(32);
const TOKEN = 'tier1-e2e-token';
const SAFE_RELATIVE_ERROR = 'placeholder path must be a safe relative path';
const DOT_SEGMENT_ERROR = 'placeholder path must be a non-empty relative path without dot segments';

/**
 * Mirrors vendor/televault-cfapi/src/placeholders.rs:validate_relative_segments.
 * Any drive letter, colon, NUL, UNC prefix, leading root slash or dot segment
 * is rejected so tests immediately catch absolute-path leaks to the sidecar.
 */
function validatePlaceholderRelativePath(relPath) {
  if (typeof relPath !== 'string') {
    throw new Error(SAFE_RELATIVE_ERROR);
  }
  if (
    relPath.includes('\0')
    || relPath.includes(':')
    || relPath.startsWith('\\\\')
    || relPath.startsWith('//')
  ) {
    throw new Error(SAFE_RELATIVE_ERROR);
  }
  const trimmed = relPath.replace(/^[\\/]+|[\\/]+$/g, '');
  if (!trimmed) {
    throw new Error(DOT_SEGMENT_ERROR);
  }
  if (path.isAbsolute(trimmed)) {
    throw new Error('placeholder path must be relative');
  }
  const segments = trimmed.split(/[\\/]+/);
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes(':') || segment.includes('\0')) {
      throw new Error(DOT_SEGMENT_ERROR);
    }
  }
  return segments.join('/');
}

/** Deterministic in-memory Telegram transport recording every uploaded part. */
class MemoryTelegram {
  constructor() {
    this.nextId = 1;
    this.messages = new Map();
    this.uploads = [];
    this.deletedIds = [];
  }

  async uploadFile(localPath, displayName, caption, onProgress) {
    const bytes = fs.readFileSync(localPath);
    const msgId = this.nextId++;
    this.messages.set(msgId, { bytes, displayName, caption });
    this.uploads.push({ msgId, size: bytes.length, displayName, caption });
    if (typeof onProgress === 'function') onProgress(1, 'memory');
    return { msgId, size: bytes.length };
  }

  async *readRange(part, start, end) {
    const record = this.messages.get(part.msgId);
    if (!record) throw new Error(`missing msgId ${part.msgId}`);
    yield record.bytes.subarray(start, end + 1);
  }

  async deleteMessages(ids) {
    for (const id of ids) {
      this.deletedIds.push(id);
      this.messages.delete(id);
    }
  }
}

async function createPipeline(t) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-upload-e2e-l1-'));
  const syncRootPath = path.join(tempDir, 'SyncRoot');
  const partsDir = path.join(tempDir, 'parts');
  const indexPath = path.join(tempDir, 'index.json');
  fs.mkdirSync(syncRootPath, { recursive: true });
  fs.mkdirSync(partsDir, { recursive: true });

  const index = new IndexStore(indexPath);
  const telegram = new MemoryTelegram();
  const logs = [];
  const stateCalls = [];

  const driveServer = new DriveServer({
    index,
    storage: telegram,
    tmpDir: partsDir,
    token: TOKEN,
    getMasterKey: () => MASTER_KEY,
    getPartSizeMib: () => 1,
    log: (...args) => logs.push(args.join(' ')),
  });

  t.after(async () => {
    await driveServer.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const port = await driveServer.listen(0);
  const baseUrl = `http://127.0.0.1:${port}`;

  const sendToSidecarMock = async (cmd) => {
    if (cmd.action === 'setInSyncState') {
      const normalized = validatePlaceholderRelativePath(cmd.path);
      stateCalls.push({ path: normalized, rawPath: cmd.path, state: cmd.state });
      return { ok: true };
    }
    throw new Error(`unexpected sidecar action: ${String(cmd.action)}`);
  };

  const remoteBridge = new CfApiRemoteBridge({
    syncRootPath,
    baseUrl,
    token: TOKEN,
    send: sendToSidecarMock,
    log: (...args) => logs.push(args.join(' ')),
  });

  const tracker = new SyncStateTracker();
  const bridge = new CfApiSyncBridge({
    syncRootPath,
    fs: {
      stat: (targetPath) => fs.statSync(targetPath),
      exists: (targetPath) => fs.existsSync(targetPath),
      isOpenForWriting: () => false,
    },
    tracker,
    uploads: remoteBridge,
    placeholders: remoteBridge,
    toCfInSyncState,
    localIndex: {
      fingerprintOf: (indexPathKey) => {
        const node = index.get(indexPathKey);
        if (!node || node.type !== 'file') return null;
        return { size: node.size, mtimeMs: node.mtime };
      },
    },
    log: (...args) => logs.push(args.join(' ')),
  });

  const writeLocalFile = (relPath, content) => {
    const absPath = path.join(syncRootPath, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content);
    return absPath;
  };

  /**
   * Computes an event timestamp strictly after the written file's filesystem
   * mtimeMs so coarse clock/NTFS granularity never exceeds LOCAL_EDIT_EPSILON_MS
   * and triggers a spurious DEFERRED ('not-in-sync') during deterministic tests.
   */
  const eventAtFor = (absPath) => {
    const mtimeMs = fs.existsSync(absPath) ? Math.ceil(fs.statSync(absPath).mtimeMs) : 0;
    return Math.max(Date.now(), mtimeMs + 10);
  };

  return {
    syncRootPath,
    index,
    telegram,
    tracker,
    bridge,
    stateCalls,
    logs,
    sendToSidecarMock,
    writeLocalFile,
    eventAtFor,
  };
}

test('upload e2e L1: arquivo pequeno placeholder vai de not-in-sync para in-sync com indice atualizado', async (t) => {
  const { bridge, index, telegram, stateCalls, logs, writeLocalFile, eventAtFor } = await createPipeline(t);
  const content = Buffer.from('conteudo de teste nivel 1');
  const absPath = writeLocalFile('hello.txt', content);

  const result = await bridge.handle({
    kind: 'create',
    path: absPath,
    isPlaceholder: true,
    at: eventAtFor(absPath),
  });

  assert.equal(result, 'in-sync', `esperado in-sync; logs:\n${logs.join('\n')}`);
  assert.equal(bridge.hasPendingPath(absPath), false, 'nao deve restar operacao pendente');
  assert.equal(telegram.uploads.length, 1, 'arquivo pequeno deve gerar 1 envio');

  const node = index.get('/hello.txt');
  assert.ok(node, 'indice deve conter /hello.txt');
  assert.equal(node.size, content.length);
  assert.equal(node.parts.length, 1);
  assert.ok(telegram.messages.has(node.parts[0].msgId));

  assert.deepEqual(
    stateCalls.map((call) => [call.path, call.state]),
    [
      ['hello.txt', CF_IN_SYNC_STATE.NOT_IN_SYNC],
      ['hello.txt', CF_IN_SYNC_STATE.IN_SYNC],
    ],
  );
});

test('upload e2e L1: arquivo multipart envia todas as partes e registra todas no indice', async (t) => {
  const { bridge, index, telegram, stateCalls, logs, writeLocalFile, eventAtFor } = await createPipeline(t);
  const payloadSize = Math.floor(1.5 * 1024 * 1024) + 1234;
  const payload = crypto.randomBytes(payloadSize);
  const absPath = writeLocalFile('big.bin', payload);

  const result = await bridge.handle({
    kind: 'create',
    path: absPath,
    isPlaceholder: true,
    at: eventAtFor(absPath),
  });

  assert.equal(result, 'in-sync', `esperado in-sync; logs:\n${logs.join('\n')}`);
  assert.equal(bridge.hasPendingPath(absPath), false);

  const node = index.get('/big.bin');
  assert.ok(node, 'indice deve conter /big.bin');
  assert.equal(node.size, payloadSize);
  assert.ok(node.parts.length >= 2, `esperado >= 2 partes, obtido ${node.parts.length}`);
  assert.equal(telegram.uploads.length, node.parts.length, 'todas as partes devem chegar no transporte');
  for (const part of node.parts) {
    assert.ok(telegram.messages.has(part.msgId), `parte msgId=${part.msgId} ausente no transporte`);
  }

  assert.deepEqual(
    stateCalls.map((call) => [call.path, call.state]),
    [
      ['big.bin', CF_IN_SYNC_STATE.NOT_IN_SYNC],
      ['big.bin', CF_IN_SYNC_STATE.IN_SYNC],
    ],
  );
});

test('upload e2e L1: subpasta aninhada preserva caminho relativo (docs/2026/nota.txt)', async (t) => {
  const { bridge, index, telegram, stateCalls, logs, writeLocalFile, eventAtFor } = await createPipeline(t);
  const absPath = writeLocalFile('docs/2026/nota.txt', Buffer.from('nota aninhada'));

  const result = await bridge.handle({
    kind: 'create',
    path: absPath,
    isPlaceholder: true,
    at: eventAtFor(absPath),
  });

  assert.equal(result, 'in-sync', `esperado in-sync; logs:\n${logs.join('\n')}`);
  assert.equal(telegram.uploads.length, 1);
  assert.ok(index.get('/docs/2026/nota.txt'), 'indice deve registrar o caminho completo aninhado');
  assert.deepEqual(
    stateCalls.map((call) => [call.path, call.state]),
    [
      ['docs/2026/nota.txt', CF_IN_SYNC_STATE.NOT_IN_SYNC],
      ['docs/2026/nota.txt', CF_IN_SYNC_STATE.IN_SYNC],
    ],
  );
});

test('upload e2e L1: rename e delete apos upload atualizam indice e estado sem reenvio fantasma', async (t) => {
  const { bridge, index, telegram, tracker, logs, writeLocalFile, eventAtFor } = await createPipeline(t);
  const oldPath = writeLocalFile('origem.txt', Buffer.from('move me'));
  const newPath = path.join(path.dirname(oldPath), 'destino.txt');

  assert.equal(
    await bridge.handle({ kind: 'create', path: oldPath, isPlaceholder: true, at: eventAtFor(oldPath) }),
    'in-sync',
    `create falhou; logs:\n${logs.join('\n')}`,
  );
  const uploadsAfterCreate = telegram.uploads.length;
  const createdMsgIds = index.get('/origem.txt').parts.map((part) => part.msgId);

  fs.renameSync(oldPath, newPath);
  assert.equal(
    await bridge.handle({
      kind: 'rename',
      fromPath: oldPath,
      path: newPath,
      isPlaceholder: true,
      at: eventAtFor(newPath),
    }),
    'in-sync',
    `rename falhou; logs:\n${logs.join('\n')}`,
  );
  assert.equal(telegram.uploads.length, uploadsAfterCreate, 'rename nao pode reenviar bytes');
  assert.equal(index.get('/origem.txt'), null, 'caminho antigo deve sumir do indice');
  assert.ok(index.get('/destino.txt'), 'novo caminho deve existir no indice');
  assert.equal(tracker.stateOf(newPath), 'in-sync');

  fs.rmSync(newPath);
  assert.equal(
    await bridge.handle({ kind: 'delete', path: newPath, isPlaceholder: true, at: eventAtFor(newPath) }),
    'in-sync',
    `delete falhou; logs:\n${logs.join('\n')}`,
  );
  assert.equal(telegram.uploads.length, uploadsAfterCreate, 'delete nao pode disparar reenvio');
  assert.equal(index.get('/destino.txt'), null, 'arquivo deletado deve sumir do indice');
  assert.equal(tracker.stateOf(newPath), 'unknown');
  for (const msgId of createdMsgIds) {
    assert.ok(telegram.deletedIds.includes(msgId), `msgId=${msgId} deve ser removido do transporte`);
  }
});

test('regressao contrato placeholders: setInSyncState rejeita caminho absoluto, dois-pontos ou dot-segments', async (t) => {
  const { sendToSidecarMock } = await createPipeline(t);

  await assert.rejects(
    () => sendToSidecarMock({ action: 'setInSyncState', path: 'C:/SyncRoot/hello.txt', state: CF_IN_SYNC_STATE.IN_SYNC }),
    { message: SAFE_RELATIVE_ERROR },
  );
  await assert.rejects(
    () => sendToSidecarMock({ action: 'setInSyncState', path: 'C:\\SyncRoot\\hello.txt', state: CF_IN_SYNC_STATE.IN_SYNC }),
    { message: SAFE_RELATIVE_ERROR },
  );
  await assert.rejects(
    () => sendToSidecarMock({ action: 'setInSyncState', path: 'docs/stream:alt', state: CF_IN_SYNC_STATE.IN_SYNC }),
    { message: SAFE_RELATIVE_ERROR },
  );
  await assert.rejects(
    () => sendToSidecarMock({ action: 'setInSyncState', path: 'docs/../secret.txt', state: CF_IN_SYNC_STATE.IN_SYNC }),
    { message: DOT_SEGMENT_ERROR },
  );
  await assert.rejects(
    () => sendToSidecarMock({ action: 'setInSyncState', path: '', state: CF_IN_SYNC_STATE.IN_SYNC }),
    { message: DOT_SEGMENT_ERROR },
  );
});
