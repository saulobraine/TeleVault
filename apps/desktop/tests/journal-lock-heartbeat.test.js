'use strict';
// P2-1 heartbeat: a legitimate holder running longer than the stale window
// must not be taken over mid-operation. The holder's token is rewritten
// with a fresh timestamp at stale/3 by _startJournalLockHeartbeat; a dead
// holder's token (no heartbeat) is still taken over after the stale age.
// Windows encurtados via lockOptions (defaults de producao inalterados).
//
// Holder/contender are separate PROCESSES (spawned children), because the
// in-process write chain correctly serializes same-process callers before
// they ever contend on the lockfile — a single-process fixture would test
// the chain, not the cross-process heartbeat.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { OrphanDeleteJournal } = require('../src/webdav/orphan-journal');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-journal-hb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const lockPathOf = (dir) => path.join(dir, 'orphan-deletes.json.lock');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnHolder(dir) {
  const script = `
    const { OrphanDeleteJournal } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'webdav', 'orphan-journal.js'))});
    (async () => {
      const journal = new OrphanDeleteJournal(process.argv[process.argv.length - 1], null, { lockTimeoutMs: 3000, lockStaleMs: 300 });
      await journal._serialized(async () => {
        console.log('HELD');
        await new Promise((resolve) => setTimeout(resolve, 1500));
      });
      console.log('RELEASED');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  const child = spawn(process.execPath, ['-e', script, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c.toString(); });
  return { child, out: () => out };
}

test('operacao longa alem do stale encurtado nao sofre takeover (heartbeat renova o token)', async (t) => {
  const dir = tempDir(t);
  const { child, out } = spawnHolder(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  {
    const deadline = Date.now() + 3000;
    while (!out().includes('HELD') && Date.now() < deadline) await sleep(10);
  }
  assert.ok(out().includes('HELD'), 'holder deve adquirir e segurar o lock');

  await sleep(700); // >2x o stale encurtado (300ms): sem heartbeat, seria assumivel
  // O heartbeat reescreve o token no lugar (truncate + write), entao uma leitura
  // pode cair no meio da reescrita e ver o arquivo vazio/parcial (sob carga isso
  // acontece). Reler ate observar um token completo; a asserção de frescura
  // abaixo continua intacta: um heartbeat morto deixaria o timestamp velho.
  let ts = NaN;
  {
    const deadline = Date.now() + 1000;
    do {
      let token = '';
      try { token = fs.readFileSync(lockPathOf(dir), 'utf8'); } catch { /* reescrita em voo */ }
      ts = token.includes(':') ? Number(token.slice(token.lastIndexOf(':') + 1)) : NaN;
      if (Number.isFinite(ts) && ts > 0) break;
      await sleep(5);
    } while (Date.now() < deadline);
  }
  assert.ok(Date.now() - ts < 300, `heartbeat deve manter o token fresco (idade=${Date.now() - ts}ms)`);

  const contender = new OrphanDeleteJournal(dir, null, { lockTimeoutMs: 250, lockStaleMs: 300 });
  await assert.rejects(
    () => contender.record([{ msgId: 9901, size: 1, encSize: 1 }]),
    (err) => err.code === 'orphan-journal-lock-busy',
  );

  const exitCode = await new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  assert.equal(exitCode, 0, 'holder conclui limpo apos a operacao longa');
  // Post-merge recurrence (dev pos-#188): the contender's 250ms injected
  // budget must also cover the holder's release landing just after its
  // deadline — under runner starvation the child can release a beat past
  // a short acquire window. Production waits 5s; the test now waits by
  // EVENT (holder exit observed above) with the production-scale budget
  // for this final write, so the assert tests release, not the clock.
  const finisher = new OrphanDeleteJournal(dir, null, { lockTimeoutMs: 5000, lockStaleMs: 300 });
  await finisher.record([{ msgId: 9901, size: 1, encSize: 1 }]);
  assert.deepEqual((await finisher.load()).map((p) => p.msgId), [9901]);
  assert.equal(fs.existsSync(lockPathOf(dir)), false, 'heartbeat parado e lock liberado no fim');
});

test('processo morto (sem heartbeat) continua tomavel apos o stale', async (t) => {
  const dir = tempDir(t);
  const deadToken = `424242:${crypto.randomUUID()}:${Date.now() - 60_000}`;
  fs.writeFileSync(lockPathOf(dir), deadToken, { encoding: 'utf8', flag: 'wx' });
  const journal = new OrphanDeleteJournal(dir, null, { lockTimeoutMs: 2000, lockStaleMs: 1000 });
  await journal.record([{ msgId: 9902, size: 1, encSize: 1 }]);
  assert.deepEqual((await journal.load()).map((p) => p.msgId), [9902]);
  assert.equal(fs.existsSync(lockPathOf(dir)), false);
});
