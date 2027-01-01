'use strict';
// Regression: default retention is 15 days, one file per day. 16 daily files
// (Nov 30 + Dec 1..15) must prune down to exactly 15: the window cut is the
// 15th oldest file (Dec 1, 14 days before today) and the 16th (Nov 30) goes.
// Rotation stays daily and buffered writes still flush cleanly.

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

function dailyFile(dir, isoDay) {
  return path.join(dir, `main-${isoDay}.log`);
}

function seedDays(dir, days) {
  for (const day of days) fs.writeFileSync(dailyFile(dir, day), 'linha\n');
}

function dailyCount(dir) {
  return fs.readdirSync(dir).filter((name) => /^main-\d{4}-\d{2}-\d{2}\.log$/.test(name)).length;
}

test('FileLogger com retencao default de 15 dias mantem no maximo 15 arquivos diarios e preserva buffer', () => {
  const dir = tempDir('tv-retention15-');
  try {
    // 16 daily files: Nov 30 (the 16th oldest) plus Dec 1..15 (today = Dec 15).
    seedDays(dir, ['2026-11-30']);
    seedDays(dir, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
      .map((day) => `2026-12-${String(day).padStart(2, '0')}`));

    // Constructor runs prune immediately; flush() materializes the buffered write on today's file.
    const logger = new FileLogger({
      logDir: dir,
      prefix: 'main',
      now: () => new Date(2026, 11, 15, 12, 0, 0),
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
    });
    logger.log('POST_PRUNE_MARKER');
    logger.flush();

    assert.equal(fs.existsSync(dailyFile(dir, '2026-11-30')), false,
      'arquivo de 2026-11-30 (16o mais antigo) deve ser removido');
    for (const day of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]) {
      const iso = `2026-12-${String(day).padStart(2, '0')}`;
      assert.equal(fs.existsSync(dailyFile(dir, iso)), true,
        `arquivo de ${iso} (dentro da janela de 15 dias) deve permanecer`);
    }
    assert.equal(dailyCount(dir), 15, 'exatamente 15 arquivos diarios permanecem');
    assert.match(fs.readFileSync(dailyFile(dir, '2026-12-15'), 'utf8'), /POST_PRUNE_MARKER/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('_prune mantem o 15o arquivo diario da janela e apaga o 16o', () => {
  const dir = tempDir('tv-retention-edge-');
  try {
    const oldestKept = '2026-12-01'; // 14 dias antes de 2026-12-15
    const firstDeleted = '2026-11-30'; // 15 dias antes: 16o arquivo
    seedDays(dir, [firstDeleted, oldestKept]);

    new FileLogger({
      logDir: dir,
      now: () => new Date(2026, 11, 15, 23, 59, 59),
      setTimer: () => ({ unref() {} }),
      clearTimer: () => {},
    });

    assert.equal(fs.existsSync(dailyFile(dir, oldestKept)), true,
      'o 15o arquivo (mais antigo da janela) permanece, mesmo no fim do dia');
    assert.equal(fs.existsSync(dailyFile(dir, firstDeleted)), false,
      'o 16o arquivo e apagado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
