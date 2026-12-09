'use strict';
// Safe-open failure flows: real openSafeFileViaHelper + createNativeSafeOpen
// with fake helper children. Each failure (missing helper, bad header,
// timeout, EOF before VERIFY) must abort BEFORE any commit: the gated
// committer only renames onto the destination after a verified clean EOF.
// A happy-path control proves the gate does commit when the helper verifies.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadDesktopModule } = require('./paths');
const { fakeSafeOpenChild, commitGatedStream } = require('./fakes');

const {
  openSafeFileViaHelper,
  SafeOpenHelperUnavailableError,
} = loadDesktopModule('src/cfapi/safe-open-helper-client');
const { createNativeSafeOpen } = loadDesktopModule('src/cfapi/sync-headless-runtime');

function isUnavailableWith(reasonPattern) {
  return (error) => error instanceof SafeOpenHelperUnavailableError
    && error.code === 'headless-safe-open-capability-unavailable'
    && reasonPattern.test(error.message);
}

function destState(destPath) {
  return {
    exists: fs.existsSync(destPath),
    partExists: fs.existsSync(destPath + '.part'),
  };
}

async function tryOpenAndCommit(cfg, absPath, destPath) {
  const opened = await openSafeFileViaHelper(cfg, absPath);
  return commitGatedStream(opened.stream, destPath);
}

function baseCfg(root, spawnImpl, extra = {}) {
  return {
    helperPath: path.join(root, 'fake-helper.exe'),
    canonicalRoot: root,
    existsSync: () => true,
    spawnImpl,
    ...extra,
  };
}

async function runSafeOpenFailures(ctx) {
  const dir = path.join(ctx.tempRoot, 'safeopen');
  const root = path.join(dir, 'root');
  const sourceFile = path.join(root, 'docs', 'a.txt');
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, 'conteudo-sintetico');
  const counts = { cases: [], spawns: {} };

  // missing: helper binary absent -> fail closed before any spawn.
  {
    let spawns = 0;
    const dest = path.join(dir, 'missing.out');
    await assert.rejects(
      () => tryOpenAndCommit(baseCfg(root, () => {
        spawns += 1;
        throw new Error('must not spawn');
      }, { existsSync: () => false }), sourceFile, dest),
      isUnavailableWith(/helper-missing/),
    );
    assert.deepEqual(destState(dest), { exists: false, partExists: false });
    counts.spawns.missing = spawns;
    counts.cases.push('missing:helper-missing:no-spawn:no-commit');
  }

  // bad-header: non-JSON first line -> reject before resolving the open.
  {
    let spawns = 0;
    const child = fakeSafeOpenChild({
      onRequest: (c) => c.stdout.write(Buffer.from('HELLO\n')),
    });
    const dest = path.join(dir, 'badheader.out');
    await assert.rejects(
      () => tryOpenAndCommit(baseCfg(root, () => { spawns += 1; return child; }), sourceFile, dest),
      isUnavailableWith(/bad-header/),
    );
    assert.deepEqual(destState(dest), { exists: false, partExists: false });
    counts.spawns.badHeader = spawns;
    counts.cases.push('bad-header:no-commit');
  }

  // timeout: silent helper -> header never arrives within timeoutMs.
  {
    const child = fakeSafeOpenChild({ onRequest: () => {} });
    const dest = path.join(dir, 'timeout.out');
    const keepAlive = setInterval(() => {}, 10);
    const startedAt = Date.now();
    try {
      await assert.rejects(
        () => tryOpenAndCommit(
          baseCfg(root, () => child, { timeoutMs: 150 }),
          sourceFile,
          dest,
        ),
        isUnavailableWith(/timeout/),
      );
    } finally {
      clearInterval(keepAlive);
    }
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2500, 'timeout deve disparar perto de 150ms, veio ' + elapsedMs);
    assert.deepEqual(destState(dest), { exists: false, partExists: false });
    counts.timeoutElapsedMs = elapsedMs;
    counts.cases.push('timeout:no-commit');
  }

  // mid-body EOF before VERIFY: stream errors, verification stays false,
  // and the gated committer discards the partial body (no commit).
  {
    const child = fakeSafeOpenChild({
      onRequest: (c) => {
        c.stdout.write(Buffer.from(JSON.stringify({ v: 1, size: 10, id: 'x' }) + '\n'));
        c.stdout.write(Buffer.from('abc'));
        c.stdout.end();
      },
    });
    const safeOpen = createNativeSafeOpen(baseCfg(root, () => child));
    const opened = await safeOpen(root, sourceFile);
    const dest = path.join(dir, 'midbody.out');
    await assert.rejects(
      () => commitGatedStream(opened.stream, dest),
      (error) => error.code === 'EVERIFYFAILED',
    );
    assert.equal(await opened.verifyUnchanged(), false);
    assert.deepEqual(destState(dest), { exists: false, partExists: false });
    counts.cases.push('mid-body-eof:EVERIFYFAILED:no-commit');
  }

  // happy control: framed header + body + VERIFY ok commits exactly once.
  {
    const child = fakeSafeOpenChild({
      onRequest: (c) => {
        c.stdout.write(Buffer.from(JSON.stringify({ v: 1, size: 5, id: 'x' }) + '\n'));
        c.stdout.write(Buffer.from('hello'));
      },
      onVerify: (c) => c.stderr.write('TELEVAULT-VERIFY ok\n'),
    });
    const safeOpen = createNativeSafeOpen(baseCfg(root, () => child));
    const opened = await safeOpen(root, sourceFile);
    const dest = path.join(dir, 'happy.out');
    const committed = await commitGatedStream(opened.stream, dest);
    assert.equal(committed.bytes, 5);
    assert.equal(await opened.verifyUnchanged(), true);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'hello');
    counts.happyBytes = committed.bytes;
    counts.cases.push('happy:verified:committed');
  }

  return { name: 'safeopen-failures', status: 'PASS', counts };
}

module.exports = { runSafeOpenFailures };
