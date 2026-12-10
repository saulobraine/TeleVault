'use strict';
// P2 (residue of P1-2): sweep-orphans is an explicit opt-in CLI invocation.
// Dry-run is the default: no runtime construction, no deletion, exits 0.
// --execute delegates to runtime.sweepOrphanDeletes() exactly once.
// TEMP/fakes only: no profile, no network, no real Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DESKTOP_DIR = process.env.TELEVAULT_DESKTOP_DIR
  ? path.resolve(process.env.TELEVAULT_DESKTOP_DIR)
  : path.resolve(__dirname, '..');
const cli = require(path.join(DESKTOP_DIR, 'scripts', 'televault-cli.js'));
const { parseCliArgs, executeSweepOrphansCommand, runCli, CLI_USAGE } = cli;

const ROOT = process.platform === 'win32' ? 'C:\\SyncRoot' : '/sync-root';

test('parser: sweep-orphans sem --execute é dry-run (execute=false)', () => {
  const parsed = parseCliArgs(['sweep-orphans', ROOT]);
  assert.equal(parsed.command, 'sweep-orphans');
  assert.equal(parsed.syncRoot, path.resolve(ROOT));
  assert.equal(parsed.execute, false, 'default NUNCA executa o sweep');
});

test('parser: sweep-orphans --execute liga execute=true', () => {
  const parsed = parseCliArgs(['sweep-orphans', ROOT, '--execute']);
  assert.equal(parsed.command, 'sweep-orphans');
  assert.equal(parsed.execute, true);
});

test('parser: sweep-orphans sem syncRoot ou com extra falha tipado', () => {
  assert.throws(() => parseCliArgs(['sweep-orphans']), /Uso:.*sweep-orphans/);
  assert.throws(() => parseCliArgs(['sweep-orphans', ROOT, 'extra']), /Uso:.*sweep-orphans/);
  assert.match(CLI_USAGE, /sweep-orphans/);
});

test('execução: dry-run não constrói runtime nem chama sweep (default seguro)', async () => {
  const parsed = parseCliArgs(['sweep-orphans', ROOT]);
  let factoryCalls = 0;
  let sweepCalls = 0;
  const lines = [];
  const result = await executeSweepOrphansCommand(parsed, {
    stdout: (line) => lines.push(JSON.parse(line)),
    async createRuntime() { factoryCalls++; throw new Error('dry-run não pode construir runtime'); },
    runtime: {
      syncRootPath: parsed.syncRoot,
      async close() {},
      async sweepOrphanDeletes() { sweepCalls++; },
    },
  });
  assert.deepEqual(result, { mode: 'sweep-dry-run', syncRoot: parsed.syncRoot, executed: false });
  assert.equal(factoryCalls, 0);
  assert.equal(sweepCalls, 0, 'dry-run jamais deleta');
  assert.deepEqual(lines, [result]);
});

test('execução: --execute chama sweepOrphanDeletes exatamente uma vez', async () => {
  const parsed = parseCliArgs(['sweep-orphans', ROOT, '--execute']);
  let sweepCalls = 0;
  const result = await executeSweepOrphansCommand(parsed, {
    stdout: () => {},
    runtime: {
      syncRootPath: parsed.syncRoot,
      async close() {},
      async sweepOrphanDeletes() { sweepCalls++; },
    },
  });
  assert.deepEqual(result, { mode: 'sweep-executed', syncRoot: parsed.syncRoot, executed: true });
  assert.equal(sweepCalls, 1);
});

test('execução: --execute sem runtime/sweep/root errado falha tipado sem deletar', async () => {
  const parsed = parseCliArgs(['sweep-orphans', ROOT, '--execute']);
  await assert.rejects(() => executeSweepOrphansCommand(parsed, { stdout: () => {} }), /nenhuma parte foi apagada/);
  await assert.rejects(() => executeSweepOrphansCommand(parsed, {
    stdout: () => {},
    runtime: { syncRootPath: parsed.syncRoot, async close() {} },
  }), /não expõe sweepOrphanDeletes; nenhuma parte foi apagada/);
  let sweepCalls = 0;
  await assert.rejects(() => executeSweepOrphansCommand(parsed, {
    stdout: () => {},
    runtime: {
      syncRootPath: 'C:\\OtherRoot',
      async close() {},
      async sweepOrphanDeletes() { sweepCalls++; },
    },
  }), /outro SyncRoot; nenhuma parte foi apagada/);
  assert.equal(sweepCalls, 0);
});

test('runCli: dry-run default sai 0 sem factory; --execute fecha o runtime uma vez', async () => {
  const originalExitCode = process.exitCode;
  try {
    let factoryCalls = 0;
    process.exitCode = 0;
    await runCli(['sweep-orphans', ROOT], {
      stdout: () => {},
      async createRuntime() { factoryCalls++; throw new Error('dry-run não constrói'); },
    });
    assert.equal(factoryCalls, 0, 'runCli dry-run não constrói runtime');
    assert.equal(process.exitCode, 0);

    let closed = 0;
    let sweepCalls = 0;
    process.exitCode = 0;
    await runCli(['sweep-orphans', ROOT, '--execute'], {
      stdout: () => {},
      async createRuntime(root) {
        factoryCalls++;
        return {
          syncRootPath: root,
          async close() { closed++; },
          async sweepOrphanDeletes() { sweepCalls++; },
        };
      },
    });
    assert.equal(factoryCalls, 1);
    assert.equal(sweepCalls, 1);
    assert.equal(closed, 1);
    assert.equal(process.exitCode, 0);
  } finally {
    process.exitCode = originalExitCode;
  }
});

test('disco TEMP: dry-run preserva o journal byte a byte (nada apagado)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-sweep-dry-'));
  try {
    const journalDir = path.join(dir, 'checkpoints');
    fs.mkdirSync(journalDir, { recursive: true });
    const journalFile = path.join(journalDir, 'orphan-deletes.json');
    const before = JSON.stringify([{ msgId: 42, size: 9, chat: { type: 'channel', id: 7 }, dono: true }]);
    fs.writeFileSync(journalFile, before);
    const parsed = parseCliArgs(['sweep-orphans', dir]);
    await executeSweepOrphansCommand(parsed, { stdout: () => {} });
    assert.equal(fs.readFileSync(journalFile, 'utf8'), before, 'dry-run não toca o journal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
