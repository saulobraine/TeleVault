'use strict';
// Entrypoint spawn flows: real `node scripts/televault-cli.js` child with
// stripped env and TEMP APPDATA/data-dir/root. No real profile is read.
// --help and no-args expectations encode the DESIRED contract asserted
// strictly. History: Vektor measured DEFECT-CLI-HELP-MISSING (--help
// absent) and DEFECT-CLI-NOARGS-USAGE (no-args omitting sync-bidirectional)
// against the entrypoint; harness re-measurement on 2026-12-09 found both
// fixed in source+artifact (televault-cli.ts 02:05:58, .js 02:06:24), so
// these flows now PASS on the desired behaviour and any regression is an
// unexpected FAIL naming the original defect signature.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  DESKTOP_DIR,
  ENTRYPOINT,
  cleanEnv,
  snapshotDir,
  snapshotsEqual,
} = require('./paths');

function runEntrypoint(args, appDataDir) {
  return spawnSync(process.execPath, [ENTRYPOINT, ...args], {
    cwd: DESKTOP_DIR,
    env: cleanEnv(appDataDir),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function combinedOf(result) {
  return (result.stdout || '') + '\n' + (result.stderr || '');
}

function firstErrorLine(output) {
  return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0] || '';
}

const HELP_SIGNATURE = /Comando desconhecido: --help/;
const NOARGS_SIGNATURE = /Informe um comando: upload, download, ls ou sync\./;

async function runSpawnHelp(ctx) {
  const dir = path.join(ctx.tempRoot, 'spawn-help');
  fs.mkdirSync(dir, { recursive: true });
  const result = runEntrypoint(['--help'], path.join(dir, 'appdata'));
  const output = combinedOf(result);
  const counts = {
    exitCode: result.status,
    stdoutBytes: (result.stdout || '').length,
    stderrBytes: (result.stderr || '').length,
    firstLine: firstErrorLine(output),
  };
  const desired = result.status === 0
    && /upload/.test(output)
    && /download/.test(output)
    && /sync-bidirectional/.test(output)
    && /--data-dir/.test(output);
  if (desired) {
    return {
      name: 'spawn-help',
      status: 'PASS',
      detail: 'contrato --help observado; defeito Vektor DEFECT-CLI-HELP-MISSING consta como corrigido (remedido em fonte+artefato, re-medido pelo harness)',
      counts,
    };
  }
  if (result.status !== 0 && HELP_SIGNATURE.test(output)) {
    return {
      name: 'spawn-help',
      status: 'FAIL',
      defect: 'DEFECT-CLI-HELP-MISSING',
      detail: 'regressao: --help voltou a sair!=0 como comando desconhecido',
      counts,
    };
  }
  return {
    name: 'spawn-help',
    status: 'FAIL',
    detail: 'assinatura inesperada para --help (exit ' + result.status + ')',
    counts,
  };
}

async function runSpawnNoArgs(ctx) {
  const dir = path.join(ctx.tempRoot, 'spawn-noargs');
  fs.mkdirSync(dir, { recursive: true });
  const result = runEntrypoint([], path.join(dir, 'appdata'));
  const output = combinedOf(result);
  const counts = {
    exitCode: result.status,
    firstLine: firstErrorLine(output),
  };
  const desired = result.status !== 0 && /sync-bidirectional/.test(output);
  if (desired) {
    return {
      name: 'spawn-noargs',
      status: 'PASS',
      detail: 'sem-args cita sync-bidirectional; defeito Vektor DEFECT-CLI-NOARGS-USAGE consta como corrigido (re-medido pelo harness)',
      counts,
    };
  }
  if (result.status !== 0 && NOARGS_SIGNATURE.test(output) && !/sync-bidirectional/.test(output)) {
    return {
      name: 'spawn-noargs',
      status: 'FAIL',
      defect: 'DEFECT-CLI-NOARGS-USAGE',
      detail: 'regressao: mensagem sem-args voltou a omitir sync-bidirectional',
      counts,
    };
  }
  return {
    name: 'spawn-noargs',
    status: 'FAIL',
    detail: 'assinatura inesperada para sem-args (exit ' + result.status + ')',
    counts,
  };
}

async function runSpawnPreview(ctx) {
  const dir = path.join(ctx.tempRoot, 'spawn-preview');
  const appDataDir = path.join(dir, 'appdata');
  const dataDir = path.join(dir, 'data');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'synthetic-a');
  fs.writeFileSync(path.join(rootDir, 'sub', 'b.txt'), 'synthetic-b');
  const before = snapshotDir(rootDir);
  const result = runEntrypoint(
    ['--data-dir', dataDir, 'sync-bidirectional', rootDir, '--all'],
    appDataDir,
  );
  const output = combinedOf(result);
  const rootUnchanged = snapshotsEqual(before, snapshotDir(rootDir));
  const dataDirFiles = fs.readdirSync(dataDir);
  const counts = {
    exitCode: result.status,
    rootUnchanged,
    dataDirFiles: dataDirFiles.length,
    firstLine: firstErrorLine(output),
  };
  assert.equal(result.status, 1, 'preview sem perfil deve falhar fechado (exit 1); saida: ' + output);
  assert.match(
    output,
    /headless-profile|config-read-failed|perfil|Runtime headless|SyncJobService|safe-local/i,
    'preview deve nomear o bloqueio de perfil/runtime; saida: ' + output,
  );
  assert.ok(rootUnchanged, 'raiz TEMP nao pode mudar num preview que falhou');
  assert.deepEqual(dataDirFiles, [], 'data-dir TEMP deve continuar vazio');
  return { name: 'spawn-preview', status: 'PASS', counts };
}

module.exports = { runSpawnHelp, runSpawnNoArgs, runSpawnPreview };
