'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DESKTOP_ROOT = path.resolve(__dirname, '..');

function collectTestFiles(directory = path.join(DESKTOP_ROOT, 'tests')) {
  if (!fs.existsSync(directory)) return [];
  const files = [];

  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && entry.name.endsWith('.test.js')) {
        files.push(path.relative(DESKTOP_ROOT, absolute).split(path.sep).join('/'));
      }
    }
  }

  visit(directory);
  return files.sort();
}

function chunkFiles(files, batchSize) {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new TypeError('batchSize deve ser um inteiro positivo');
  }
  const batches = [];
  for (let index = 0; index < files.length; index += batchSize) {
    batches.push(files.slice(index, index + batchSize));
  }
  return batches;
}

function parseTapSummary(output) {
  const read = (name) => {
    const match = output.match(new RegExp('^# ' + name + ' (\\d+)\\s*$', 'm'));
    return match ? Number(match[1]) : null;
  };
  return {
    tests: read('tests'),
    passed: read('pass'),
    failed: read('fail'),
    cancelled: read('cancelled'),
    skipped: read('skipped'),
    todo: read('todo'),
  };
}

function isCompleteTapSummary(summary) {
  const keys = ['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo'];
  if (keys.some((key) => !Number.isInteger(summary[key]) || summary[key] < 0)) return false;
  const classified = summary.passed + summary.failed + summary.cancelled + summary.skipped + summary.todo;
  return summary.tests > 0 && classified === summary.tests;
}

function positiveInteger(value, fallback, label) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new TypeError(label + ' deve ser um inteiro positivo');
  }
  return parsed;
}

function runBatches(options = {}) {
  const files = options.files || collectTestFiles();
  if (files.length === 0) throw new Error('Nenhum arquivo *.test.js encontrado para executar');
  const batchSize = positiveInteger(options.batchSize, 20, 'batchSize');
  const timeoutMs = positiveInteger(options.timeoutMs, 150000, 'timeoutMs');
  const testTimeoutMs = positiveInteger(options.testTimeoutMs, 60000, 'testTimeoutMs');
  const batches = chunkFiles(files, batchSize);
  const results = [];

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    const args = [
      '--test',
      '--test-force-exit',
      '--test-concurrency=2',
      '--test-reporter=tap',
      '--test-timeout=' + testTimeoutMs,
      ...batch,
    ];
    const execution = spawnSync(process.execPath, args, {
      cwd: DESKTOP_ROOT,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: process.env,
    });
    const output = [execution.stdout, execution.stderr].filter(Boolean).join('\n');
    const summary = parseTapSummary(output);
    const timedOut = Boolean(execution.error && execution.error.code === 'ETIMEDOUT');
    const result = {
      index: index + 1,
      files: batch,
      status: execution.status,
      timedOut,
      error: execution.error ? execution.error.message : null,
      summary,
    };
    results.push(result);

    process.stdout.write(
      '[batch ' + (index + 1) + '/' + batches.length + '] ' +
      batch.length + ' arquivos; ' +
      (timedOut ? 'TIMEOUT' : 'exit=' + execution.status) +
      '; testes=' + (summary.tests === null ? 'N/A' : summary.tests) +
      '; falhas=' + (summary.failed === null ? 'N/A' : summary.failed) + '\n'
    );

    if (timedOut || execution.error || execution.status !== 0 || !isCompleteTapSummary(summary)) {
      result.outputTail = output.slice(-12000);
      break;
    }
  }

  const totals = results.reduce((total, item) => {
    for (const key of ['tests', 'passed', 'failed', 'cancelled', 'skipped', 'todo']) {
      if (item.summary[key] !== null) total[key] += item.summary[key];
    }
    return total;
  }, { tests: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 });

  const report = {
    generatedAt: new Date().toISOString(),
    desktopRoot: DESKTOP_ROOT,
    discoveredFiles: files.length,
    batchSize,
    timeoutMs,
    testTimeoutMs,
    completedBatches: results.length,
    totalBatches: batches.length,
    complete: results.length === batches.length && results.every((item) =>
      !item.timedOut && !item.error && item.status === 0 && isCompleteTapSummary(item.summary)
    ),
    totals,
    batches: results,
  };

  const reportPath = options.reportPath || path.join(os.tmpdir(), 'televault-desktop-test-batches.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write('Resumo: ' + JSON.stringify(totals) + '\n');
  process.stdout.write('Relatório: ' + reportPath + '\n');

  return report;
}

if (require.main === module) {
  try {
    const report = runBatches({
      batchSize: process.env.TELEVAULT_TEST_BATCH_SIZE,
      timeoutMs: process.env.TELEVAULT_TEST_BATCH_TIMEOUT_MS,
      testTimeoutMs: process.env.TELEVAULT_TEST_TIMEOUT_MS,
      reportPath: process.env.TELEVAULT_TEST_BATCH_REPORT,
    });
    if (!report.complete || report.totals.failed > 0) process.exitCode = 1;
  } catch (error) {
    process.stderr.write((error.stack || error.message) + '\n');
    process.exitCode = 1;
  }
}

module.exports = { collectTestFiles, chunkFiles, parseTapSummary, isCompleteTapSummary, runBatches };
