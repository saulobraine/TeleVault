'use strict';
// Regression: retention prune must survive one stale entry that refuses
// deletion (locked file / delete denied) and still prune the other stale
// files. Probe 2026-12-09: fs.rmSync throws mid-loop (ERR_FS_EISDIR on a
// directory named *.log; EPERM under an exclusive FileShare.None handle in
// the probe) and prune()'s single try aborts the remaining deletions on
// every round (constructor + each midnight rollover).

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

function plantLockedStale(dir) {
  // Planted first: directory enumeration returns it before the siblings
  // planted afterwards (observed on this platform), so a mid-loop abort
  // strands every stale file planted after it. A directory named *.log
  // makes fs.rmSync (non-recursive) throw ERR_FS_EISDIR: delete denied.
  const locked = path.join(dir, 'main-2026-11-20.log');
  fs.mkdirSync(locked);
  return locked;
}

test('prune continua apos nao conseguir apagar stale travado', () => {
  const dir = tempDir('tv-prune-locked-');
  const locked = plantLockedStale(dir);
  const staleA = path.join(dir, 'main-2026-11-21.log');
  const staleB = path.join(dir, 'main-2026-11-22.log');
  fs.writeFileSync(staleA, 'velho\n');
  fs.writeFileSync(staleB, 'velho\n');
  const kept = path.join(dir, 'main-2026-12-03.log');
  fs.writeFileSync(kept, 'novo\n');

  new FileLogger({
    logDir: dir,
    prefix: 'main',
    retentionDays: 7,
    now: () => new Date(2026, 11, 4, 12, 0, 0),
  });

  assert.equal(fs.existsSync(locked), true, 'entrada travada permanece');
  assert.equal(fs.existsSync(staleA), false, 'stale desbloqueado apos o travado deve ser podado');
  assert.equal(fs.existsSync(staleB), false, 'stale desbloqueado apos o travado deve ser podado');
  assert.equal(fs.existsSync(kept), true, 'dentro da retencao permanece');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('prune continua no ramo de diagnostico arquivado apos falha de delete', () => {
  const dir = tempDir('tv-prune-locked-arch-');
  const locked = plantLockedStale(dir);
  const archived = path.join(dir, 'startup-lock-2026-11-01.log');
  fs.writeFileSync(archived, 'diagnostico velho\n');
  const old = new Date(2026, 10, 1, 12, 0, 0);
  fs.utimesSync(archived, old, old);

  new FileLogger({
    logDir: dir,
    prefix: 'main',
    retentionDays: 7,
    now: () => new Date(2026, 11, 4, 12, 0, 0),
  });

  assert.equal(fs.existsSync(locked), true, 'entrada travada permanece');
  assert.equal(fs.existsSync(archived), false, 'diagnostico arquivado stale deve ser podado mesmo com trava anterior');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('logger segue escrevendo sem lancar com stale travado no prune', () => {
  const dir = tempDir('tv-prune-locked-write-');
  plantLockedStale(dir);
  let now = new Date(2026, 11, 4, 10, 0, 0);
  const logger = new FileLogger({ logDir: dir, prefix: 'main', now: () => now });

  logger.log('BOOT_MARKER prune-locked-write');
  logger.flush();
  const day1 = path.join(dir, 'main-2026-12-04.log');
  assert.match(fs.readFileSync(day1, 'utf8'), /BOOT_MARKER prune-locked-write/);

  now = new Date(2026, 11, 5, 0, 0, 1); // rollover runs prune again
  logger.log('segunda linha');
  logger.flush();
  const day2 = path.join(dir, 'main-2026-12-05.log');
  assert.match(fs.readFileSync(day2, 'utf8'), /segunda linha/);
  assert.match(fs.readFileSync(day1, 'utf8'), /BOOT_MARKER prune-locked-write/);

  fs.rmSync(dir, { recursive: true, force: true });
});
