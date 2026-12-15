'use strict';
// Regression: default retention is 3 days. 4 stale daily files plus today's
// must be pruned down to today + the 3 most recent, while the ones inside the
// window survive the constructor prune.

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

test('FileLogger com retencao default de 3 dias mantem no maximo 3 arquivos diarios', () => {
  const dir = tempDir('tv-retention3-');

  // 5 daily files beyond the window (Dec 8-11) + 3 inside (12-14) + today (15).
  for (const day of [8, 9, 10, 11, 12, 13, 14, 15]) {
    fs.writeFileSync(path.join(dir, `main-2026-12-${String(day).padStart(2, '0')}.log`), 'linha\n');
  }

  // Constructor runs prune: only the 3 most recent daily files survive.
  new FileLogger({
    logDir: dir,
    prefix: 'main',
    now: () => new Date(2026, 11, 15, 12, 0, 0),
  });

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

  fs.rmSync(dir, { recursive: true, force: true });
});
