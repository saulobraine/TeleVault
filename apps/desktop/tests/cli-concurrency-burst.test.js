'use strict';
// Multi-process burst hunt: 5 simultaneous CLI processes (standalone
// preview/ls with synthetic TEMP env, plus in-process SyncCore fakes) over
// the SAME synthetic dataDir. Invariants per burst: named typed errors only
// (no generic collapse, no stack dump), root/dataDir/roaming snapshots
// byte-identical, no leftover lock/index files, no deadlock (every child
// finishes). TEMP/fakes only; children spawned here are the only processes
// ever signalled (timeout guard).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createSyncCore } = require('../src/cli/sync-core');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'televault-cli.js');
const BURST_SIZE = 5;
const BURST_ROUNDS = 3;
const CHILD_TIMEOUT_MS = 30000;

function snapshotFiles(dir, prefix = '') {
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const fullPath = path.join(dir, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) entries.push(...snapshotFiles(fullPath, relative));
    else entries.push(`${relative}:${stat.size}:${fs.readFileSync(fullPath, 'utf8')}`);
  }
  return entries;
}

function makeSyntheticBase() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-burst-'));
  const rootDir = path.join(baseDir, 'root');
  const dataDir = path.join(baseDir, 'data');
  const roamingDir = path.join(baseDir, 'roaming');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(dataDir);
  fs.mkdirSync(roamingDir);
  fs.writeFileSync(path.join(rootDir, 'keep.txt'), 'synthetic');
  fs.mkdirSync(path.join(rootDir, 'docs'));
  fs.writeFileSync(path.join(rootDir, 'docs', 'note.txt'), 'synthetic-note', { encoding: 'utf8' });
  return { baseDir, rootDir, dataDir, roamingDir };
}

function cleanEnv(appDataDir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('TELEVAULT_') && value !== undefined) env[key] = value;
  }
  env.APPDATA = appDataDir;
  env.USERPROFILE = appDataDir;
  return env;
}

function spawnCliAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...args], { env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`filho excedeu ${CHILD_TIMEOUT_MS}ms: ${args.join(' ')}`));
    }, CHILD_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, output: `${stdout}${stderr}` });
    });
  });
}

function assertBurstUnchanged(base, rootBefore, burstLabel) {
  assert.deepEqual(snapshotFiles(base.rootDir), rootBefore, `${burstLabel}: root sintético mutou`);
  assert.deepEqual(fs.readdirSync(base.dataDir), [], `${burstLabel}: dataDir ganhou arquivos/locks`);
  assert.deepEqual(fs.readdirSync(base.roamingDir), [], `${burstLabel}: roaming sintético ganhou arquivos`);
}

function assertNamedFailure(result, expectedPattern, forbiddenFragments, label) {
  assert.equal(result.status, 1, `${label}: exit inesperado, saída: ${result.output}`);
  assert.match(result.output, expectedPattern, label);
  assert.ok(!result.output.includes('falha inesperada'), `${label}: erro não nomeado vazou: ${result.output}`);
  assert.ok(!/\n\s*at\s+.*:\d+:\d+/.test(result.output), `${label}: stack trace na saída visível`);
  for (const fragment of forbiddenFragments) {
    assert.ok(!result.output.includes(fragment), `${label}: saída vazou: ${fragment}`);
  }
}

test('concorrência: burst 5× preview standalone no mesmo dataDir TEMP, 3 rajadas, sem corrupção nem erro não nomeado', async (t) => {
  const base = makeSyntheticBase();
  const rootBefore = snapshotFiles(base.rootDir);
  const env = cleanEnv(base.roamingDir);
  try {
    for (let round = 1; round <= BURST_ROUNDS; round++) {
      const startedAt = Date.now();
      const results = await Promise.all(
        Array.from({ length: BURST_SIZE }, () => spawnCliAsync(
          ['sync-bidirectional', base.rootDir, '--all', '--data-dir', base.dataDir],
          env,
        )),
      );
      const elapsedMs = Date.now() - startedAt;
      t.diagnostic(`burst preview round=${round} processes=${BURST_SIZE} elapsed=${elapsedMs}ms`);
      results.forEach((result, index) => {
        assertNamedFailure(
          result, /sem prova safe-local/, [base.baseDir],
          `preview round=${round} child=${index}`,
        );
      });
      assertBurstUnchanged(base, rootBefore, `preview round=${round}`);
    }
  } finally {
    fs.rmSync(base.baseDir, { recursive: true, force: true });
  }
});

test('concorrência: burst misto ls×2 + preview×3 no mesmo dataDir TEMP, 3 rajadas, erro nomeado por comando', async (t) => {
  const base = makeSyntheticBase();
  const rootBefore = snapshotFiles(base.rootDir);
  const env = cleanEnv(base.roamingDir);
  try {
    for (let round = 1; round <= BURST_ROUNDS; round++) {
      const startedAt = Date.now();
      const jobs = [
        ...Array.from({ length: 2 }, () => spawnCliAsync(['--data-dir', base.dataDir, 'ls'], env)
          .then((result) => ({ kind: 'ls', result }))),
        ...Array.from({ length: 3 }, () => spawnCliAsync(
          ['sync-bidirectional', base.rootDir, '--all', '--data-dir', base.dataDir], env,
        ).then((result) => ({ kind: 'preview', result }))),
      ];
      const outcomes = await Promise.all(jobs);
      const elapsedMs = Date.now() - startedAt;
      t.diagnostic(`burst misto round=${round} processes=${BURST_SIZE} elapsed=${elapsedMs}ms`);
      for (const { kind, result } of outcomes) {
        if (kind === 'ls') {
          assertNamedFailure(result, /Credenciais ausentes/, [base.baseDir], `ls round=${round}`);
        }
        if (kind === 'preview') {
          assertNamedFailure(result, /sem prova safe-local/, [base.baseDir], `preview round=${round}`);
        }
      }
      assertBurstUnchanged(base, rootBefore, `burst misto round=${round}`);
    }
  } finally {
    fs.rmSync(base.baseDir, { recursive: true, force: true });
  }
});

test('concorrência: 5 previewDryRun simultâneos no mesmo SyncCore leem índice compartilhado em TEMP sem mutar', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-cli-burst-core-'));
  const sharedIndexPath = path.join(baseDir, 'indice.json');
  const syntheticItems = [
    { path: 'a.txt', status: 'upload-eligible', reason: 'synthetic-a' },
    { path: 'b.txt', status: 'conflict', reason: 'synthetic-b' },
  ];
  fs.writeFileSync(sharedIndexPath, JSON.stringify({ items: syntheticItems }));
  const contentBefore = fs.readFileSync(sharedIndexPath, 'utf8');
  let startCalls = 0;
  const runtime = {
    syncRootPath: 'C:\\SyncRoot',
    async previewDryRun() {
      const raw = await fs.promises.readFile(sharedIndexPath, 'utf8');
      const parsed = JSON.parse(raw);
      return { status: 'ready', items: parsed.items };
    },
    async preview() { assert.fail('previewDryRun nunca deve virar preview executável'); },
    async start() { startCalls++; return { status: 'busy' }; },
    getStatus() { return null; },
    cancel() { return null; },
    async close() {},
  };
  const core = createSyncCore({ runtime, probeRootSafety: async () => 'safe-local' });
  const input = { syncRoot: 'C:\\SyncRoot', direction: 'local-to-cloud', scope: { kind: 'all' } };
  try {
    const results = await Promise.all(
      Array.from({ length: BURST_SIZE }, () => core.previewDryRun(input)),
    );
    for (const result of results) {
      assert.equal(result.status, 'ready');
      assert.deepEqual(result.items, syntheticItems);
      assert.deepEqual(result.conflicts, [{ path: 'b.txt', status: 'conflict', reason: 'synthetic-b' }]);
    }
    assert.equal(startCalls, 0);
    assert.equal(fs.readFileSync(sharedIndexPath, 'utf8'), contentBefore, 'índice compartilhado não pode mudar');
    assert.deepEqual(fs.readdirSync(baseDir), ['indice.json'], 'nenhum lock/journal residual pode sobrar');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
