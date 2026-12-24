'use strict';
// Crash-resume hunt: kill the fake mid-job at item k, abandon the service
// instance, then resume on a FRESH SyncJobService over the same TEMP journal,
// published index and local index. Faithful host snapshot model (mirrors
// sync-headless-runtime buildSnapshot): remote = published index only
// (finalize never ran for the crashed job), local = disk, localIndex =
// per-item persisted puts, base = empty. Resume set must be exactly the
// unfinished items: no done repeated, no pending skipped, journal unique.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SyncJobService } = require('../src/cfapi/sync-jobs');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');

const TOTAL_ITEMS = 12;
const ITEM_NAMES = Array.from({ length: TOTAL_ITEMS }, (_, i) => 'item-' + String(i).padStart(2, '0') + '.txt');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function readJsonMap(workdir, name) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(workdir, name), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readLines(workdir, name) {
  try {
    return fs.readFileSync(path.join(workdir, name), 'utf8')
      .split('\n').filter((line) => line.length > 0).map((line) => line.trim());
  } catch {
    return [];
  }
}

function toSnapshotEntry(record) {
  return {
    path: record.path,
    type: 'file',
    exists: true,
    size: record.size,
    mtimeMs: record.mtimeMs,
    metadataKnown: true,
  };
}

function buildHostSnapshot(workdir) {
  return {
    syncRootPath: 'C:\\SyncRoot',
    indexRevision: 4,
    remoteEntries: Object.values(readJsonMap(workdir, 'published.json')).map(toSnapshotEntry),
    localEntries: ITEM_NAMES.map((name) => toSnapshotEntry({ path: name, size: 10, mtimeMs: 100 })),
    localIndexEntries: Object.values(readJsonMap(workdir, 'localindex.json')).map(toSnapshotEntry),
    baseEntries: [],
    probes: ITEM_NAMES.map((name) => ({ path: name, exists: true, isPlaceholder: false, hydrated: true })),
  };
}

function makeInstance(workdir, tag, calls, options = {}) {
  const journal = new SyncJournalStore(path.join(workdir, 'journal.json'));
  const crashGate = options.crashGate || null;
  const service = new SyncJobService({
    async getSnapshot() { return buildHostSnapshot(workdir); },
    async uploadLocal(relPath) {
      calls.push({ instance: tag, path: relPath });
      if (crashGate && relPath === crashGate.path) await crashGate.gate.promise;
      const indexMap = readJsonMap(workdir, 'localindex.json');
      indexMap[relPath] = { path: relPath, size: 10, mtimeMs: 100 };
      fs.writeFileSync(path.join(workdir, 'localindex.json'), JSON.stringify(indexMap));
      fs.appendFileSync(path.join(workdir, 'executed.jsonl'), relPath + '\n');
      journal.upsert({
        path: relPath,
        type: 'file',
        remoteFileId: 'rem-' + relPath,
        size: 10,
        remoteMtimeMs: 100,
        localFileId: 'loc-' + relPath,
        lastUsn: 0,
        localMtimeMs: 100,
        pinState: 'unspecified',
        hydrated: true,
        inSync: true,
        lastError: null,
        conflictOrigin: null,
      });
      journal.saveSync();
      return { ok: true };
    },
    async getPlaceholder(p) { return { path: p, exists: true, isPlaceholder: false, hydrated: true }; },
    async materializePlaceholder() { },
    async hydratePlaceholder() { },
  });
  return { service, journal };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(2);
  }
  return predicate();
}

async function startAndDrain(service) {
  const preview = await service.preview({ direction: 'local-to-cloud', scope: { kind: 'all' } });
  assert.equal(preview.status, 'ready');
  const started = await service.start(preview.planId, preview.planRevision);
  assert.equal(started.status, 'started');
  return started.jobId;
}

async function waitTerminal(service, jobId, timeoutMs = 5000) {
  const found = await waitFor(() => {
    const snap = service.getStatus(jobId);
    return snap && ['completed', 'partial', 'failed', 'cancelled'].includes(snap.state);
  }, timeoutMs);
  assert.ok(found, 'job nunca terminou: ' + jobId);
  return service.getStatus(jobId);
}

async function runCrashResume(workdir, crashAfterDone) {
  const calls = [];
  const crashPath = ITEM_NAMES[crashAfterDone];
  const gate = deferred();
  let instanceA = null;
  let jobA = null;
  try {
    instanceA = makeInstance(workdir, 'A', calls, { crashGate: { path: crashPath, gate } });
    jobA = await startAndDrain(instanceA.service);
  const crashStarted = await waitFor(() => calls.some((call) => call.instance === 'A' && call.path === crashPath));
  assert.ok(crashStarted, 'fake nunca chegou ao item do crash ' + crashPath);
  // Simulated crash: instance A abandoned mid-item (gate never resolves, no
  // cancel/shutdown). Instance B is fresh over the same TEMP journal/index.
  const journalAfterCrash = loadJournalPaths(workdir);
  const executedAfterCrash = readLines(workdir, 'executed.jsonl');

  let outcome;
  let failure = null;
  try {
    const instanceB = makeInstance(workdir, 'B', calls);
  const jobB = await startAndDrain(instanceB.service);
  const finalB = await waitTerminal(instanceB.service, jobB);
  assert.equal(finalB.state, 'completed');

    outcome = {
    callsA: calls.filter((call) => call.instance === 'A').map((call) => call.path),
    callsB: calls.filter((call) => call.instance === 'B').map((call) => call.path),
    journalAfterCrash,
    executedAfterCrash,
    finalJournalPaths: loadJournalPaths(workdir),
    executedFinal: readLines(workdir, 'executed.jsonl'),
    jobA,
    jobB,
  };
  } catch (error) {
    failure = error;
  }
  gate.resolve();
  await waitFor(() => {
    const snapA = instanceA.service.getStatus(jobA);
    return snapA && ['completed', 'partial', 'failed', 'cancelled'].includes(snapA.state);
  }, 3000);
  if (failure) throw failure;
  return outcome;
  } finally {
    gate.resolve();
    try {
      if (instanceA && jobA) {
        instanceA.service.cancel(jobA);
        await waitFor(() => {
          const snapA = instanceA.service.getStatus(jobA);
          return snapA && ['completed', 'partial', 'failed', 'cancelled'].includes(snapA.state);
        }, 3000);
      }
    } catch {
      // Cleanup of the abandoned instance must never mask the trial outcome.
    }
  }
}

function loadJournalPaths(workdir) {
  const store = new SyncJournalStore(path.join(workdir, 'journal.json'));
  return store.list().map((entryInfo) => entryInfo.path).sort();
}

// ponytail: no Windows o rm recursivo falha com ENOTEMPTY/EPERM/EBUSY enquanto a
// instancia abandonada ainda escreve no diretorio. 5 tentativas com backoff
// curto cobrem a janela de encerramento sem mascarar outro erro.
// Caminho de upgrade: aguardar a quiescencia da instancia abandonada antes do rm.
function isTransientRemoveError(error) {
  return Boolean(error) && ['ENOTEMPTY', 'EPERM', 'EBUSY'].includes(error.code);
}

async function removeWorkdir(dir, attempt) {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    if (attempt >= 5 || !isTransientRemoveError(error)) throw error;
    await delay(25 * attempt);
    await removeWorkdir(dir, attempt + 1);
  }
}

async function withCrashWorkdir(fn) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tv-crash-resume-'));
  try {
    return await fn(dir);
  } finally {
    await removeWorkdir(dir, 1);
  }
}
for (const crashAfterDone of [0, 5, 11]) {
  test(
    'crash apos ' + crashAfterDone + ' done de 12: retomada = pendentes exatos, sem repetir done, journal final unico',
    { timeout: 30000 },
    async () => {
      const outcomes = [];
      for (let iteration = 0; iteration < 5; iteration += 1) {
        outcomes.push(await withCrashWorkdir((workdir) => runCrashResume(workdir, crashAfterDone)));
      }
      for (let iteration = 0; iteration < outcomes.length; iteration += 1) {
        const outcome = outcomes[iteration];
        const label = 'k=' + crashAfterDone + ' iteracao ' + iteration;
        const doneBeforeCrash = ITEM_NAMES.slice(0, crashAfterDone);
        const pending = ITEM_NAMES.slice(crashAfterDone);

        assert.deepEqual(
          outcome.journalAfterCrash,
          doneBeforeCrash.slice().sort(),
          label + ': journal pos-crash diverge dos done',
        );
        assert.deepEqual(
          outcome.executedAfterCrash.slice().sort(),
          doneBeforeCrash.slice().sort(),
          label + ': executados pos-crash divergem dos done',
        );
        assert.deepEqual(
          outcome.callsA.slice().sort(),
          ITEM_NAMES.slice(0, crashAfterDone + 1).slice().sort(),
          label + ': chamadas da instancia morta divergem',
        );

        const repeatedDone = outcome.callsB.filter((p) => doneBeforeCrash.includes(p));
        assert.deepEqual(
          repeatedDone,
          [],
          label + ': retomada repetiu itens done: ' + repeatedDone.join(','),
        );
        assert.deepEqual(
          outcome.callsB.slice().sort(),
          pending.slice().sort(),
          label + ': conjunto de retomada diverge dos pendentes',
        );

        assert.equal(
          new Set(outcome.finalJournalPaths).size,
          outcome.finalJournalPaths.length,
          label + ': journal final duplicado',
        );
        assert.deepEqual(
          outcome.finalJournalPaths,
          ITEM_NAMES.slice().sort(),
          label + ': journal final incompleto',
        );
        assert.equal(
          outcome.executedFinal.length,
          TOTAL_ITEMS,
          label + ': executados finais duplicados ou perdidos: ' + outcome.executedFinal.length,
        );
        assert.equal(new Set(outcome.executedFinal).size, TOTAL_ITEMS);
      }
    },
  );
}