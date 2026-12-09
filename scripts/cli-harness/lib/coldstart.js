'use strict';
// Cold-start decomposition for the CLI entrypoint and this harness:
// process boot (empty node), module imports, arg parse + first output.
// Measurements spawn fresh node processes against a TEMP copy of the CLI
// (src+scripts copied, node_modules junctioned read-only) so no real
// profile or tree state leaks in. Budgets live in perf-regression style:
// wide-margin ceilings asserted by runColdstartBudget below.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { DESKTOP_DIR, cleanEnv } = require('./paths');

const REPS = 7;

function medianOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)]);
}

function statsOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: samples.length,
    medianMs: medianOf(samples),
    minMs: Math.round(sorted[0]),
    maxMs: Math.round(sorted[sorted.length - 1]),
    samplesMs: samples.map((v) => Math.round(v)),
  };
}

function spawnWallMs(args, options = {}) {
  const startedAt = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs || 60000,
  });
  return {
    ms: performance.now() - startedAt,
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function childMeasure(scriptSource, cwd) {
  const result = spawnSync(process.execPath, ['-e', scriptSource], {
    cwd,
    env: cleanEnv(path.join(cwd, 'appdata')),
    encoding: 'utf8',
    timeout: 60000,
  });
  const lines = (result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines[lines.length - 1] || '{}';
  return { ...JSON.parse(last), status: result.status, stderr: result.stderr || '' };
}

function requireTimingScript(modulePath) {
  return 'const t0 = performance.now();'
    + 'require(' + JSON.stringify(modulePath) + ');'
    + 'console.log(JSON.stringify({ ms: performance.now() - t0 }));';
}

function helpRunTimingScript(entrypointPath) {
  return '(async () => {'
    + 'const t0 = performance.now();'
    + 'const cli = require(' + JSON.stringify(entrypointPath) + ');'
    + 'const tImports = performance.now();'
    + 'await cli.runCli(["--help"]);'
    + 'const tRun = performance.now();'
    + 'console.log(JSON.stringify({ importsMs: tImports - t0, runHelpMs: tRun - tImports }));'
    + '})().catch((e) => { console.error(e); process.exitCode = 3; });';
}

const HEAVY_MODULES = [
  'src/telegram.js',
  'src/cfapi/sync-headless-runtime.js',
  'src/cfapi/sync-jobs.js',
  'src/webdav/upload-checkpoint.js',
  'src/index-store.js',
  'src/crypto.js',
  'src/cli/upload-core.js',
  'src/cli/sync-core.js',
  'src/main/electron-user-data.js',
  'src/tuning.js',
];

function measureColdStart({ copyDir, harnessRunPath, reps = REPS, perModuleReps = 3 }) {
  const entrypoint = path.join(copyDir, 'scripts', 'televault-cli.js');
  const env = cleanEnv(path.join(copyDir, 'appdata'));
  const boot = [];
  for (let i = 0; i < reps; i += 1) boot.push(spawnWallMs(['-e', ''], { cwd: copyDir, env }).ms);
  const imports = [];
  for (let i = 0; i < reps; i += 1) {
    imports.push(childMeasure(requireTimingScript(entrypoint), copyDir).ms);
  }
  const helpRun = [];
  for (let i = 0; i < reps; i += 1) {
    helpRun.push(childMeasure(helpRunTimingScript(entrypoint), copyDir));
  }
  const help = [];
  for (let i = 0; i < reps; i += 1) {
    const r = spawnWallMs([entrypoint, '--help'], { cwd: copyDir, env });
    assert.equal(r.status, 0, '--help deve sair 0');
    help.push(r.ms);
  }
  const noargs = [];
  for (let i = 0; i < reps; i += 1) {
    const r = spawnWallMs([entrypoint], { cwd: copyDir, env });
    assert.equal(r.status, 1, 'sem-args deve sair 1');
    noargs.push(r.ms);
  }
  const harnessBogus = [];
  for (let i = 0; i < reps; i += 1) {
    const r = spawnWallMs([harnessRunPath, '--bogus-flag'], { cwd: copyDir, env });
    assert.equal(r.status, 2, 'harness com flag invalida deve sair 2');
    harnessBogus.push(r.ms);
  }
  const perModule = {};
  for (const rel of HEAVY_MODULES) {
    if (perModuleReps <= 0) break;
    const samples = [];
    for (let i = 0; i < perModuleReps; i += 1) {
      samples.push(childMeasure(requireTimingScript(path.join(copyDir, rel)), copyDir).ms);
    }
    perModule[rel] = medianOf(samples);
  }
  return {
    reps,
    nodeBootEmpty: statsOf(boot),
    entrypointImports: statsOf(imports),
    entrypointRunHelpAfterImports: {
      medianMs: medianOf(helpRun.map((r) => r.runHelpMs)),
      samplesMs: helpRun.map((r) => Math.round(r.runHelpMs)),
    },
    helpWall: statsOf(help),
    noargsWall: statsOf(noargs),
    harnessStartupToParseError: statsOf(harnessBogus),
    perModuleRequireMedianMs: perModule,
  };
}

function makeTempCopy(ctx) {
  const copyDir = path.join(ctx.tempRoot, 'coldcopy');
  fs.mkdirSync(path.join(copyDir, 'scripts'), { recursive: true });
  fs.cpSync(path.join(DESKTOP_DIR, 'src'), path.join(copyDir, 'src'), { recursive: true });
  for (const name of ['televault-cli.js', 'profile-helper-client.js']) {
    fs.copyFileSync(path.join(DESKTOP_DIR, 'scripts', name), path.join(copyDir, 'scripts', name));
  }
  fs.copyFileSync(path.join(DESKTOP_DIR, 'package.json'), path.join(copyDir, 'package.json'));
  const modulesTarget = path.join(copyDir, 'node_modules');
  const modulesSource = path.join(DESKTOP_DIR, '..', '..', 'node_modules');
  if (!fs.existsSync(modulesTarget) && fs.existsSync(modulesSource)) {
    fs.symlinkSync(modulesSource, modulesTarget, 'junction');
  }
  return copyDir;
}

// Budgets (wide-margin ceilings, perf-regression wave pattern): the tight
// gate is the imports segment (pre-fix 244ms vs fixed ~42ms, low variance);
// wall ceilings are gross-regression guards because node boot itself varies
// 75-200ms on this loaded box (measured). Harness imports are approximated
// as startup-wall minus same-run boot median.
const COLDSTART_BUDGETS_MS = {
  entrypointImportsMedianMs: 120,
  helpMedianMs: 400,
  noargsMedianMs: 400,
  harnessImportsApproxMs: 200,
};

async function runColdstartBudget(ctx) {
  const copyDir = makeTempCopy(ctx);
  const harnessRunPath = path.join(__dirname, '..', 'run.js');
  const measured = measureColdStart({
    copyDir, harnessRunPath, reps: 5, perModuleReps: 0,
  });
  assert.ok(
    measured.entrypointImports.medianMs <= COLDSTART_BUDGETS_MS.entrypointImportsMedianMs,
    'coldstart budget imports: mediana ' + measured.entrypointImports.medianMs + 'ms > teto '
      + COLDSTART_BUDGETS_MS.entrypointImportsMedianMs + 'ms (modulos pesados antes do parse; baseline pre-fix 244ms)',
  );
  assert.ok(
    measured.helpWall.medianMs <= COLDSTART_BUDGETS_MS.helpMedianMs,
    'coldstart budget help: mediana ' + measured.helpWall.medianMs + 'ms > teto '
      + COLDSTART_BUDGETS_MS.helpMedianMs + 'ms',
  );
  assert.ok(
    measured.noargsWall.medianMs <= COLDSTART_BUDGETS_MS.noargsMedianMs,
    'coldstart budget noargs: mediana ' + measured.noargsWall.medianMs + 'ms > teto '
      + COLDSTART_BUDGETS_MS.noargsMedianMs + 'ms',
  );
  const harnessImportsApproxMs = Math.max(
    0,
    measured.harnessStartupToParseError.medianMs - measured.nodeBootEmpty.medianMs,
  );
  assert.ok(
    harnessImportsApproxMs <= COLDSTART_BUDGETS_MS.harnessImportsApproxMs,
    'coldstart budget harness imports: aprox ' + harnessImportsApproxMs
      + 'ms > teto ' + COLDSTART_BUDGETS_MS.harnessImportsApproxMs
      + 'ms (imports de fluxos antes do parse; baseline pre-fix ~226ms)',
  );
  return {
    name: 'coldstart',
    status: 'PASS',
    detail: 'partida fria (boot+imports+parse ate primeira saida) dentro do orcamento nomeado; medianas de 5 corridas em copia TEMP',
    counts: { budgets: COLDSTART_BUDGETS_MS, harnessImportsApproxMs, measured },
  };
}

module.exports = { measureColdStart, makeTempCopy, runColdstartBudget, medianOf };

if (require.main === module) {
  const copyDir = process.argv[2];
  const harnessRunPath = path.join(__dirname, '..', 'run.js');
  console.log(JSON.stringify(measureColdStart({ copyDir, harnessRunPath }), null, 2));
}
