'use strict';
// F3: rajada de log() nao chama append por linha (buffer nomeado por tamanho/
// tempo) e o flush() de saida grava tudo em ordem. Usa append injetado fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { FileLogger } = require(path.join(ROOT, 'src/main/file-logger.js'));

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buffer: rajada nao faz append por linha; flush de saida grava tudo em ordem', () => {
  const dir = tempDir('tv-flush-');
  const appended = [];
  const logger = new FileLogger({
    logDir: dir,
    prefix: 'main',
    now: () => new Date(2026, 11, 4, 10, 0, 0),
    flushBytes: 1 << 20,
    flushIntervalMs: 60000,
    append: (_file, data, onDone) => { appended.push(data); onDone(); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });

  for (let i = 0; i < 500; i += 1) logger.log(`burst-${i}`);
  assert.equal(appended.length, 0, '500 linhas abaixo do teto nao podem tocar o disco');

  logger.flush();
  const body = appended.join('');
  assert.match(body, /burst-0/);
  assert.match(body, /burst-499/);
  assert.ok(body.indexOf('burst-0') < body.indexOf('burst-499'), 'ordem preservada');

  logger.flush(); // idempotente sem buffer
  assert.equal(appended.length, 1, 'flush vazio nao escreve de novo');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('buffer: teto de bytes dispara drain sem bloquear o caller', () => {
  const dir = tempDir('tv-flushsize-');
  const appended = [];
  const logger = new FileLogger({
    logDir: dir,
    prefix: 'main',
    now: () => new Date(2026, 11, 4, 10, 0, 0),
    flushBytes: 64,
    flushIntervalMs: 60000,
    append: (_file, data, onDone) => { appended.push(data); onDone(); },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });

  let ticks = 0;
  for (let i = 0; i < 200; i += 1) {
    logger.log(`x${i}-${'a'.repeat(40)}`);
    ticks += 1;
  }
  assert.equal(ticks, 200);
  assert.ok(appended.length >= 1, 'drain disparou por tamanho');

  logger.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buffer: append real (padrao) grava apos flush de saida', async () => {
  const dir = tempDir('tv-flushreal-');
  const logger = new FileLogger({
    logDir: dir,
    prefix: 'main',
    now: () => new Date(2026, 11, 4, 10, 0, 0),
    flushBytes: 1 << 20,
    flushIntervalMs: 50,
  });
  logger.log('REAL_MARKER_1');
  logger.log('REAL_MARKER_2');
  logger.flush();
  const day = path.join(dir, 'main-2026-12-04.log');
  assert.ok(fs.existsSync(day), 'flush de saida deve materializar o arquivo do dia');
  const body = fs.readFileSync(day, 'utf8');
  assert.match(body, /REAL_MARKER_1/);
  assert.match(body, /REAL_MARKER_2/);
  fs.rmSync(dir, { recursive: true, force: true });
});
