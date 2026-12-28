'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'shared/interop-fixture.json'), 'utf8'));
const { loadRustCore } = require(path.join(root, 'apps/desktop/src/native/rust-core.js'));
const cryptoMod = require(path.join(root, 'apps/desktop/src/crypto.js'));

async function main() {
  const native = loadRustCore();
  const coreVersion = native.coreVersion();
  assert.equal(typeof coreVersion, 'string');
  assert.ok(coreVersion.length > 0, 'native.coreVersion() must return a non-empty string');
  assert.equal(native.generateFileKey().length, 32);
  const masterKey = Buffer.from(fixture.constants.masterKeyB64, 'base64');
  const fileKey = Buffer.from(fixture.constants.fileKeyB64, 'base64');
  const salt = Buffer.from(fixture.scrypt.saltB64, 'base64');
  const derived = await native.deriveMasterKey(
    Buffer.from(fixture.scrypt.password, 'utf8'),
    salt,
    fixture.scrypt.N,
    fixture.scrypt.r,
    fixture.scrypt.p,
  );
  assert.deepEqual(derived, masterKey, 'N-API scrypt output must match shared fixture');

  const keyCheck = JSON.parse(native.createKeyCheck(masterKey));
  assert.equal(native.verifyKeyCheck(masterKey, JSON.stringify(keyCheck)), true);
  assert.equal(native.verifyKeyCheck(Buffer.alloc(32), JSON.stringify(keyCheck)), false);

  const fileId = fixture.constants.fileId;
  const wrapped = JSON.parse(native.wrapFileKey(masterKey, fileKey, fileId));
  assert.deepEqual(native.unwrapFileKey(masterKey, JSON.stringify(wrapped), fileId), fileKey);
  assert.throws(() => native.unwrapFileKey(masterKey, JSON.stringify(wrapped), fileId + '-wrong'));

  const plaintext = Buffer.from(fixture.constants.plainBlockB64, 'base64');
  const metadata = {
    fileId,
    partIndex: fixture.constants.partIndex,
    blockIndex: fixture.constants.blockIndex,
    plainLen: plaintext.length,
  };
  const encryptedBlock = native.encryptBlock(fileKey, plaintext, JSON.stringify(metadata));
  assert.deepEqual(native.decryptBlock(fileKey, encryptedBlock, JSON.stringify(metadata)), plaintext);
  const desktopFixtureBlock = Buffer.from(fixture.block.encB64, 'base64');
  assert.deepEqual(native.decryptBlock(fileKey, desktopFixtureBlock, JSON.stringify(metadata)), plaintext);
  const desktopBlock = cryptoMod.encryptBlock(fileKey, plaintext, metadata);
  assert.deepEqual(native.decryptBlock(fileKey, desktopBlock, JSON.stringify(metadata)), plaintext);
  const tamperedBlock = Buffer.from(encryptedBlock);
  tamperedBlock[tamperedBlock.length - 1] ^= 1;
  assert.throws(() => native.decryptBlock(fileKey, tamperedBlock, JSON.stringify(metadata)));

  const indexJson = Buffer.from(fixture.index.jsonText, 'utf8');
  const encryptedIndex = await native.encryptIndexPayload(masterKey, indexJson);
  assert.deepEqual(
    JSON.parse((await native.decryptIndexPayload(masterKey, encryptedIndex)).toString('utf8')),
    fixture.index.json,
  );
  assert.deepEqual(await cryptoMod.decryptIndexPayloadAsync(masterKey, encryptedIndex), fixture.index.json);
  const desktopIndex = await cryptoMod.encryptIndexPayloadAsync(masterKey, fixture.index.json);
  assert.deepEqual(
    JSON.parse((await native.decryptIndexPayload(masterKey, desktopIndex)).toString('utf8')),
    fixture.index.json,
  );

  const vault = {
    v: 1,
    salt: fixture.scrypt.saltB64,
    scryptParams: { N: fixture.scrypt.N, r: fixture.scrypt.r, p: fixture.scrypt.p },
    keyCheck,
  };
  const exported = await native.exportVaultKeyPayload(masterKey, JSON.stringify(vault), 'native smoke password');
  const imported = await native.importVaultKeyPayload(Buffer.from(exported), 'native smoke password');
  assert.deepEqual(imported.masterKey, masterKey);
  assert.deepEqual(JSON.parse(imported.vaultJson), vault);
  assert.equal(imported.encrypted, true);
  await assert.rejects(native.importVaultKeyPayload(Buffer.from(exported), 'wrong password'));
  const plainExport = await native.exportVaultKeyPayload(masterKey, JSON.stringify(vault));
  const plainImport = await native.importVaultKeyPayload(Buffer.from(plainExport));
  assert.deepEqual(plainImport.masterKey, masterKey);
  assert.equal(plainImport.encrypted, false);

  const desktopExport = await cryptoMod.exportVaultKeyPayload(masterKey, vault, 'desktop native parity password');
  const rustImportsDesktop = await native.importVaultKeyPayload(Buffer.from(desktopExport), 'desktop native parity password');
  assert.deepEqual(rustImportsDesktop.masterKey, masterKey);
  const rustExport = await native.exportVaultKeyPayload(masterKey, JSON.stringify(vault), 'rust desktop parity password');
  const desktopImportsRust = await cryptoMod.importVaultKeyPayload(Buffer.from(rustExport), 'rust desktop parity password');
  assert.deepEqual(desktopImportsRust.masterKey, masterKey);

  const runtime = new native.NativeRuntime();
  assert.equal(await runtime.status(), 'stopped');
  await runtime.start();
  assert.equal(await runtime.status(), 'running');
  await runtime.stop();
  assert.equal(await runtime.status(), 'stopped');

  const transferControl = new native.NativeTransferControl();
  assert.equal(transferControl.isCancelled(), false);
  await transferControl.waitUntilRunning();
  transferControl.pause();
  let resumed = false;
  const pausedWaiter = transferControl.waitUntilRunning().then(() => { resumed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resumed, false, 'paused native control must block transport workers');
  transferControl.resume();
  await pausedWaiter;
  assert.equal(resumed, true, 'resume must wake native transport workers');
  transferControl.pause();
  transferControl.cancel();
  assert.equal(transferControl.isCancelled(), true);
  await assert.rejects(transferControl.waitUntilRunning(), /cancel/i);
  assert.throws(() => transferControl.resume(), /cancel/i);
  assert.throws(() => transferControl.pause(), /cancel/i);

  let activeTransportCalls = 0;
  let maxActiveTransportCalls = 0;
  const transportBridge = new native.NativeTransportBridge(async (requestJson) => {
    activeTransportCalls += 1;
    maxActiveTransportCalls = Math.max(maxActiveTransportCalls, activeTransportCalls);
    try {
      const request = JSON.parse(requestJson);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return JSON.stringify({ ok: true, confirmedBytes: request.totalBytes });
    } finally {
      activeTransportCalls -= 1;
    }
  });
  const transportResults = await Promise.all(
    [128, 256, 512].map((totalBytes) => transportBridge.execute(JSON.stringify({ totalBytes }))),
  );
  assert.deepEqual(
    transportResults.map((result) => JSON.parse(result).confirmedBytes),
    [128, 256, 512],
  );
  assert.equal(maxActiveTransportCalls, 1, 'native transport bridge must serialize callbacks');
  await assert.rejects(
    transportBridge.execute('[]'),
    /JSON object/i,
    'transport bridge must reject invalid request envelopes',
  );
  const rejectingBridge = new native.NativeTransportBridge(async () => {
    throw new Error('native transport callback rejection');
  });
  await assert.rejects(
    rejectingBridge.execute(JSON.stringify({ totalBytes: 1 })),
    /native transport callback rejection/i,
  );

  const executorDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-native-executor-'));
  const executorJournal = path.join(executorDirectory, 'transfers.journal');
  const partCheckpointDirectory = path.join(executorDirectory, 'telegram-parts');
  const telegramContext = {
    schemaVersion: 1,
    protocol: {
      kind: 'telegramUpload',
      context: {
      checkpointTarget: {
        fileId: 'native-telegram-file',
        totalParts: 2,
        partBytes: 64,
        contentSha256: 'a'.repeat(64),
        ownerId: 'native-smoke-bot',
        dcId: 4,
      },
      totalBytes: 100,
        resumedParts: [],
      },
    },
  };
  let executorTransportCalls = 0;
  let retryTransportCalls = 0;
  let nativeExecutor;
  nativeExecutor = new native.NativeTransferExecutor(
    3,
    executorJournal,
    1,
    4,
    2,
    async (requestJson) => {
      const request = JSON.parse(requestJson);
      assert.equal(request.schemaVersion, 1);
      assert.equal(typeof request.transfer.id, 'string');
      executorTransportCalls += 1;
      if (request.transfer.id === 'telegram-upload') {
        assert.deepEqual(request.protocolContext, telegramContext.protocol, 'native transport must receive the validated Telegram protocol context');
        await nativeExecutor.reportPartConfirmed(request.transfer.id, 1);
        let inFlight = JSON.parse(await nativeExecutor.snapshot());
        assert.equal(inFlight.records.find((record) => record.id === request.transfer.id).transferredBytes, 36);
        await nativeExecutor.reportPartConfirmed(request.transfer.id, 0);
        inFlight = JSON.parse(await nativeExecutor.snapshot());
        assert.equal(inFlight.records.find((record) => record.id === request.transfer.id).transferredBytes, 100);
      }
      if (request.transfer.id === 'native-upload') {
        await nativeExecutor.reportProgress(request.transfer.id, 2048);
        const inFlight = JSON.parse(await nativeExecutor.snapshot());
        assert.equal(
          inFlight.records.find((record) => record.id === request.transfer.id).transferredBytes,
          2048,
          'reportProgress must resolve only after the journal persists the confirmed offset',
        );
      }
      if (request.transfer.id === 'retry-me' && retryTransportCalls++ === 0) {
        return JSON.stringify({ ok: false, retryable: true, message: 'temporary transport failure' });
      }
      return JSON.stringify({ ok: true, confirmedBytes: request.transfer.totalBytes });
    },
    partCheckpointDirectory,
  );
  assert.throws(
    () => new native.NativeTransferExecutor(3, executorJournal, 1, 4, 2, async () => '{}'),
    /already owns this checkpoint journal/i,
    'a journal must have only one live executor owner',
  );
  const nativeQueued = JSON.parse(await nativeExecutor.enqueue('native-upload', 'upload', 4096));
  assert.equal(nativeQueued.status, 'queued');
  const nativeCompleted = JSON.parse(await nativeExecutor.runNext());
  assert.equal(nativeCompleted.id, 'native-upload');
  assert.equal(nativeCompleted.status, 'completed');
  assert.equal(nativeCompleted.transferredBytes, 4096);
  assert.equal(JSON.parse(await nativeExecutor.snapshot()).records[0].status, 'completed');
  await nativeExecutor.enqueue('telegram-upload', 'upload', 100);
  const telegramCompleted = JSON.parse(await nativeExecutor.runNext(JSON.stringify(telegramContext)));
  assert.equal(telegramCompleted.status, 'completed');
  assert.equal(telegramCompleted.transferredBytes, 100);
  assert.equal(fs.readdirSync(partCheckpointDirectory).filter((name) => name.endsWith('.part-cp.json')).length, 0,
    'successful Telegram completion must remove its sparse checkpoint');
  await assert.rejects(
    nativeExecutor.reportProgress('native-upload', 4096),
    /No active native transfer matches this progress report/i,
    'progress reporters must be removed when a transport callback finishes',
  );
  await assert.rejects(
    nativeExecutor.reportPartConfirmed('telegram-upload', 0),
    /No active native transfer matches this part confirmation/i,
    'part reporters must be removed when a transport callback finishes',
  );

  await nativeExecutor.enqueue('retry-me', 'download', 2048);
  const retried = JSON.parse(await nativeExecutor.runNext());
  assert.equal(retried.id, 'retry-me');
  assert.equal(retried.status, 'completed');
  assert.equal(retried.attempts, 2, 'retryable transport errors must use the core retry policy');
  assert.equal(retryTransportCalls, 2);

  nativeExecutor.close();
  await assert.rejects(nativeExecutor.snapshot(), /closed/i);
  const reopenedExecutor = new native.NativeTransferExecutor(
    3,
    executorJournal,
    1,
    4,
    2,
    async () => { throw new Error('completed transfers must not be dispatched after reopen'); },
  );
  const reopenedSnapshot = JSON.parse(await reopenedExecutor.snapshot());
  assert.equal(reopenedSnapshot.records.length, 3);
  assert.ok(reopenedSnapshot.records.every((record) => record.status === 'completed'));
  assert.equal(await reopenedExecutor.runNext(), null);
  reopenedExecutor.close();
  assert.equal(executorTransportCalls, 4, 'executor must call the JS transport once per attempt');

  const pauseJournal = path.join(executorDirectory, 'pause.journal');
  let signalTransportStarted;
  let resolvePausedTransport;
  const transportStarted = new Promise((resolve) => { signalTransportStarted = resolve; });
  const pausableExecutor = new native.NativeTransferExecutor(
    2,
    pauseJournal,
    1,
    2,
    2,
    async () => {
      signalTransportStarted();
      return new Promise((resolve) => { resolvePausedTransport = resolve; });
    },
  );
  await pausableExecutor.enqueue('pause-boundary', 'upload', 1024);
  let runSettled = false;
  const pausedRun = pausableExecutor.runNext().then((value) => {
    runSettled = true;
    return value;
  });
  await transportStarted;
  pausableExecutor.pause();
  assert.throws(
    () => pausableExecutor.close(),
    /while an operation is active/i,
    'executor must not release its journal lease while transport is active',
  );
  resolvePausedTransport(JSON.stringify({ ok: true, confirmedBytes: 1024 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runSettled, false, 'pause must hold completion at the transport boundary');
  pausableExecutor.resume();
  const pauseBoundaryResult = JSON.parse(await pausedRun);
  assert.equal(pauseBoundaryResult.status, 'completed');
  pausableExecutor.close();
  fs.rmSync(executorDirectory, { recursive: true, force: true });

  process.stdout.write('PASS: Rust Core N-API load, crypto parity, TVKEY1, runtime lifecycle, transfer control, async bridge and real TransferExecutor dispatch.\\n');
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
