'use strict';
// Regression: CfSetInSyncState -> 0x80070178 (ERROR_NOT_A_CLOUD_FILE) must not
// escape as an unhandledRejection. The sidecar rejects the pending RPC; the
// folder-status bridge (createFolderStatusCallbacks) must catch it, and the
// aggregator's fire-and-forget must carry a handler so nothing reaches the
// crash guard that wrote UNHANDLED REJECTION to crash-reports.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { CfApiManager } = require('../src/cfapi');
const { FolderStatusAggregator } = require('../src/cfapi/folder-status');
const { createFolderStatusCallbacks, isNotACloudFileError } = require('../src/main/cfapi-helpers');

function createFakeSidecar() {
  const proc = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.destroyed = false;
  stdin.writeCalls = [];
  stdin.write = (chunk, cb) => {
    stdin.writeCalls.push(chunk);
    if (typeof cb === 'function') cb(null);
    return true;
  };
  proc.stdin = stdin;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
  };
  return proc;
}

function createManager(logs = []) {
  return new CfApiManager({
    syncRootPath: 'C:\\Users\\Test\\TeleVault',
    driveServer: { port: 0, token: '' },
    telegramStorage: {},
    indexStore: { list: () => [], allNodes: () => [] },
    log: (...args) => logs.push(args.map(String).join(' ')),
  });
}

/** Sidecar replies to the pending rpc with an error carrying `error`. */
function replyPendingWithError(proc, manager, error) {
  const line = proc.stdin.writeCalls.at(-1).toString();
  const id = JSON.parse(line).id;
  proc.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, ok: false, error })}\n`));
  return manager;
}

test('isNotACloudFileError reconhece 0x80070178 em pt/en', () => {
  assert.equal(isNotACloudFileError(new Error('CfSetInSyncState: O arquivo não é um arquivo de nuvem. (0x80070178)')), true);
  assert.equal(isNotACloudFileError(new Error('CfSetInSyncState: not a cloud file (0x80070178)')), true);
  assert.equal(isNotACloudFileError(new Error('CfSetInSyncState: access denied (0x80070005)')), false);
});

test('createFolderStatusCallbacks engole 0x80070178 e propaga demais erros', async () => {
  const logs = [];
  const failing = createFolderStatusCallbacks(async () => {
    throw new Error('CfSetInSyncState: O arquivo não é um arquivo de nuvem. (0x80070178)');
  }, (...args) => logs.push(args.map(String).join(' ')));
  await assert.doesNotReject(() => failing.setInSyncState('docs', true));
  assert.ok(logs.some((l) => /0x80070178|placeholder/i.test(l)), 'aviso registrado uma vez');

  const denied = createFolderStatusCallbacks(async () => {
    throw new Error('CfSetInSyncState: access denied (0x80070005)');
  });
  await assert.rejects(() => denied.setInSyncState('docs', true), /access denied/);
});

test('CfSetInSyncState 0x80070178 nao vira unhandledRejection', async () => {
  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const manager = createManager();
    const proc = createFakeSidecar();
    manager.attachSidecarListeners(proc);

    // The aggregator drives the call fire-and-forget, exactly like production.
    const agg = new FolderStatusAggregator({
      debounceMs: 5,
      ...createFolderStatusCallbacks((cmd) => manager.sendCommand(cmd)),
    });

    // Arm one pending setInSyncState, then reject it from the sidecar.
    const pending = manager.sendCommand({ action: 'setInSyncState', path: 'docs', state: 1 });
    replyPendingWithError(proc, manager, 'CfSetInSyncState: O arquivo não é um arquivo de nuvem. (0x80070178)');
    await assert.rejects(pending, /0x80070178/);

    // Drive the real fire-and-forget path through the aggregator: every RPC now
    // rejects with 0x80070178. Without handlers this is the exact shape that the
    // crash guard logged as UNHANDLED REJECTION -> crash-reports.
    manager.sendCommand = () => Promise.reject(new Error('CfSetInSyncState: O arquivo não é um arquivo de nuvem. (0x80070178)'));
    agg.setFileState('docs/a.txt', 'pending');
    agg.setFileState('docs/a.txt', 'online-only');

    // Let pending microtasks + debounce timers flush, then a macrotask turn:
    // unhandledRejection fires at the end of the turn.
    await new Promise((r) => setTimeout(r, 40));
    await new Promise((r) => setImmediate(r));

    agg.dispose();
    assert.deepEqual(rejections, [], 'nenhum unhandledRejection emitido');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
