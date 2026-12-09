'use strict';
// Utility (outside FLOW_LOADERS; not part of the default suite): fresh-child
// require cost per harness lib + boot/bogus walls. Prints one JSON object.
// Reproduce: node lib/import-cost.js
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const HARNESS_DIR = path.resolve(__dirname, '..');
const LIBS = [
  'paths', 'coldstart', 'flows-sync', 'flows-upload', 'flows-download',
  'flows-safeopen', 'flows-spawn', 'bench', 'perf2', 'flows-v3', 'fakes',
];

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)]);
}

function requireMs(modulePath) {
  const script = 'const t0 = performance.now();'
    + 'require(' + JSON.stringify(modulePath) + ');'
    + 'console.log(JSON.stringify({ ms: performance.now() - t0 }));';
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: process.env.TEMP,
    encoding: 'utf8',
    timeout: 60000,
  });
  const lines = (result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]).ms;
}

function wallMs(args) {
  const startedAt = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd: process.env.TEMP,
    encoding: 'utf8',
    timeout: 60000,
  });
  return { ms: performance.now() - startedAt, status: result.status };
}

const out = {};
for (const name of LIBS) {
  const reps = name === 'paths' || name === 'coldstart' ? 7 : 3;
  const samples = [];
  for (let i = 0; i < reps; i += 1) {
    samples.push(requireMs(path.join(HARNESS_DIR, 'lib', name + '.js')));
  }
  out[name] = {
    medianMs: median(samples),
    minMs: Math.round(Math.min(...samples)),
    maxMs: Math.round(Math.max(...samples)),
    samplesMs: samples.map((v) => Math.round(v)),
  };
}
const bootSamples = [];
for (let i = 0; i < 7; i += 1) bootSamples.push(wallMs(['-e', '']).ms);
const bogusSamples = [];
for (let i = 0; i < 7; i += 1) {
  bogusSamples.push(wallMs([path.join(HARNESS_DIR, 'run.js'), '--bogus-flag']).ms);
}
out._bootEmpty = { medianMs: median(bootSamples), samplesMs: bootSamples.map((v) => Math.round(v)) };
out._bogusWall = { medianMs: median(bogusSamples), samplesMs: bogusSamples.map((v) => Math.round(v)) };
console.log(JSON.stringify(out, null, 2));
