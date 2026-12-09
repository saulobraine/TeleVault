'use strict';
// CLI E2E harness runner. Consumes the real desktop cores (compiled JS)
// with injected fakes/ports, TEMP profiles only, no network, no Electron.
// Exit codes: 0 = every flow matches its expectation (known defects show
// as FAIL-EXPECTED with the defect named), 1 = unexpected failure or
// --strict with expected fails, 2 = harness misuse/error.
// Flags: --only a,b | --no-bench | --bench | --perf2 | --strict |
//        --json | --out <path> | --keep-temp
// --perf2 runs only the level-2 performance flows (perf-conc, perf-soak,
// perf-spawn); --v3 runs only the v3 flows (v3-resolver-real-helper,
// v3-wrong-argv, v3-spawn-start, v3-soak-delta). Both also run when named
// via --only. Default runs exclude perf/v3 flows so the default E2E suite
// (12 flows incl. coldstart and bench) stays fast and unchanged.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { DESKTOP_DIR, makeTempDir, removeDir } = require('./lib/paths');
// Lazy flow loading (cold-start budget): flow modules pull the desktop
// cores/entrypoint graph; requiring them before parseArgs made even
// `--bogus` exits pay ~220ms of imports. Modules load on first use only.
const FLOW_LOADERS = {
  'sync-lifecycle': ['./lib/flows-sync', 'runSyncLifecycle'],
  'sync-cancel': ['./lib/flows-sync', 'runSyncCancel'],
  'upload-resume': ['./lib/flows-upload', 'runUploadResume'],
  'upload-cancel': ['./lib/flows-upload', 'runUploadCancel'],
  'download-range': ['./lib/flows-download', 'runDownloadRange'],
  'download-tamper': ['./lib/flows-download', 'runDownloadTamper'],
  'safeopen-failures': ['./lib/flows-safeopen', 'runSafeOpenFailures'],
  'spawn-help': ['./lib/flows-spawn', 'runSpawnHelp'],
  'spawn-noargs': ['./lib/flows-spawn', 'runSpawnNoArgs'],
  'spawn-preview': ['./lib/flows-spawn', 'runSpawnPreview'],
  coldstart: ['./lib/coldstart', 'runColdstartBudget'],
  bench: ['./lib/bench', 'runBench'],
  'perf-conc': ['./lib/perf2', 'runPerfConc'],
  'perf-soak': ['./lib/perf2', 'runPerfSoak'],
  'perf-spawn': ['./lib/perf2', 'runPerfSpawn'],
  'v3-resolver-real-helper': ['./lib/flows-v3', 'runV3ResolverRealHelper'],
  'v3-wrong-argv': ['./lib/flows-v3', 'runV3WrongArgv'],
  'v3-spawn-start': ['./lib/flows-v3', 'runV3SpawnStart'],
  'v3-soak-delta': ['./lib/flows-v3', 'runV3SoakDelta'],
};
const loadedFlows = new Map();

function loadFlow(name) {
  if (!loadedFlows.has(name)) {
    const [modulePath, exportName] = FLOW_LOADERS[name];
    loadedFlows.set(name, require(modulePath)[exportName]);
  }
  return loadedFlows.get(name);
}

const ALL_FLOWS = Object.keys(FLOW_LOADERS);

const PERF_FLOW_NAMES = new Set(['perf-conc', 'perf-soak', 'perf-spawn']);
const V3_FLOW_NAMES = new Set([
  'v3-resolver-real-helper', 'v3-wrong-argv', 'v3-spawn-start', 'v3-soak-delta',
]);

function parseArgs(argv) {
  const options = { only: null, bench: true, perf2: false, v3: false, strict: false, json: false, out: null, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--only') {
      const value = argv[i + 1];
      if (!value) throw new Error('--only exige lista separada por virgula');
      i += 1;
      options.only = value.split(',').map((name) => name.trim()).filter(Boolean);
    } else if (arg === '--bench') {
      options.bench = true;
    } else if (arg === '--no-bench') {
      options.bench = false;
    } else if (arg === '--perf2') {
      options.perf2 = true;
    } else if (arg === '--v3') {
      options.v3 = true;
    } else if (arg === '--strict') {
      options.strict = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--out') {
      const value = argv[i + 1];
      if (!value) throw new Error('--out exige um caminho');
      i += 1;
      options.out = path.resolve(value);
    } else if (arg === '--keep-temp') {
      options.keepTemp = true;
    } else {
      throw new Error('flag desconhecida: ' + arg);
    }
  }
  return options;
}

function selectFlows(options) {
  let flows = ALL_FLOWS.filter((name) => {
    const onlyNamed = options.only !== null && options.only.includes(name);
    if (PERF_FLOW_NAMES.has(name)) return options.perf2 || onlyNamed;
    if (V3_FLOW_NAMES.has(name)) return options.v3 || onlyNamed;
    if (options.perf2 || options.v3) return false;
    return options.bench || name !== 'bench';
  });
  if (options.only) {
    const known = new Set(ALL_FLOWS);
    const unknown = options.only.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new Error('fluxos desconhecidos: ' + unknown.join(', ') + '; disponiveis: ' + [...known].join(', '));
    }
    flows = flows.filter((name) => options.only.includes(name));
  }
  return flows;
}

function compactCounts(counts) {
  if (!counts) return '';
  const text = JSON.stringify(counts);
  return text.length > 110 ? text.slice(0, 107) + '...' : text;
}

function printTable(results) {
  const nameWidth = Math.max('fluxo'.length, ...results.map((r) => r.name.length));
  const statusWidth = Math.max('status'.length, ...results.map((r) => r.status.length));
  console.log('fluxo'.padEnd(nameWidth) + '  ' + 'status'.padEnd(statusWidth) + '  ms      contagens');
  for (const result of results) {
    const label = result.defect ? result.status + '(' + result.defect + ')' : result.status;
    console.log(
      result.name.padEnd(nameWidth) + '  '
      + label.padEnd(statusWidth) + '  '
      + String(result.ms).padStart(6) + '  '
      + compactCounts(result.counts),
    );
    if (result.detail) console.log('  detalhe: ' + result.detail);
    if (result.error) console.log('  erro: ' + result.error);
    const rows = result.counts ? (result.counts.rows || result.counts.benchRows) : null;
    if (rows) {
      for (const row of rows) console.log('  ' + result.name + ': ' + JSON.stringify(row));
    }
  }
}

async function runFlow(name, ctx) {
  const startedAt = performance.now();
  try {
    const outcome = await loadFlow(name)(ctx);
    return {
      name,
      status: outcome.status || 'PASS',
      defect: outcome.defect,
      detail: outcome.detail,
      counts: outcome.counts,
      ms: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    return {
      name,
      status: 'FAIL',
      error: error instanceof Error ? error.message : String(error),
      ms: Math.round(performance.now() - startedAt),
    };
  }
}

function summarize(results) {
  const summary = { pass: 0, fail: 0, expectedFail: 0, defectFixed: 0 };
  for (const result of results) {
    if (result.status === 'PASS') summary.pass += 1;
    else if (result.status === 'FAIL-EXPECTED') summary.expectedFail += 1;
    else if (result.status === 'DEFECT-FIXED') summary.defectFixed += 1;
    else summary.fail += 1;
  }
  return summary;
}

function exitCodeFor(summary, options) {
  if (summary.fail > 0 || summary.defectFixed > 0) return 1;
  if (options.strict && summary.expectedFail > 0) return 1;
  return 0;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const flows = selectFlows(options);
  const tempRoot = makeTempDir('tv-cli-harness-');
  const ctx = { tempRoot };
  const results = [];
  try {
    for (const name of flows) {
      results.push(await runFlow(name, ctx));
    }
  } finally {
    if (!options.keepTemp) removeDir(tempRoot);
  }
  const summary = summarize(results);
  const report = {
    startedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    desktopDir: DESKTOP_DIR,
    tempRoot: options.keepTemp ? tempRoot : '(removido: ' + path.basename(tempRoot) + ' em ' + os.tmpdir() + ')',
    strict: options.strict,
    flows: results,
    summary,
  };
  if (options.out) fs.writeFileSync(options.out, JSON.stringify(report, null, 2) + '\n');
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printTable(results);
    console.log(
      'resumo: pass=' + summary.pass
      + ' fail=' + summary.fail
      + ' fail-esperado(defeitos nomeados)=' + summary.expectedFail
      + ' defeito-corrigido=' + summary.defectFixed
      + (options.keepTemp ? ' temp=' + tempRoot : ''),
    );
  }
  process.exitCode = exitCodeFor(summary, options);
}

main().catch((error) => {
  console.error('harness error: ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
});
