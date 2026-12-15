'use strict';
// Regression: default retention is 3 days. 5 stale daily files (Dec 8-12)
// beyond the 3-day window plus Dec 13-14 and today (15) must prune down to
// exactly 3 daily files (13, 14, 15). Buffered writes also flush cleanly.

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

test('FileLogger com retencao default de 3 dias mantem no maximo 3 arquivos diarios e preserva buffer', () => {
  const dir = tempDir('tv-retention3-');

  // 5 daily files beyond the 3-day window (Dec 8-12) + Dec 13-14 + today (15).
  for (const day of [8, 9, 10, 11, 12, 13, 14, 15]) {
    fs.writeFileSync(path.join(dir, `main-2026-12-${String(day).padStart(2, '0')}.log`), 'linha\n');
  }

  // Constructor runs prune immediately; flush() materializes buffered write on today's file.
  const logger = new FileLogger({
    logDir: dir,
    prefix: 'main',
    now: () => new Date(2026, 11, 15, 12, 0, 0),
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });
  logger.log('POST_PRUNE_MARKER');
  logger.flush();

  for (const day of [8, 9, 10, 11, 12]) {
    assert.equal(fs.existsSync(path.join(dir, `main-2026-12-${String(day).padStart(2, '0')}.log`)), false,
      `arquivo de 2026-12-${day} (alem dos 3 dias) deve ser removido`);
  }
  for (const day of [13, 14, 15]) {
    assert.equal(fs.existsSync(path.join(dir, `main-2026-12-${String(day).padStart(2, '0')}.log`)), true,
      `arquivo de 2026-12-${day} (dentro da janela) deve permanecer`);
  }
  assert.equal(fs.readdirSync(dir).filter((n) => /^main-2026-12-\d{2}\.log$/.test(n)).length, 3,
    'exatamente 3 arquivos diarios permanecem');
  assert.match(fs.readFileSync(path.join(dir, 'main-2026-12-15.log'), 'utf8'), /POST_PRUNE_MARKER/);

  fs.rmSync(dir, { recursive: true, force: true });
});
