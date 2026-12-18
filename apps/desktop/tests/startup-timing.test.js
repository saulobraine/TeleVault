'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createBoundedStartupFallback,
  measureStartupSync,
  monotonicNowMs,
  observeStartupPromise,
  observeStartupSignal,
  observePersistentStartupSignal,
} = require('../src/main/startup-timing');

test('fallback persiste logs anonimos com limite e permite limpeza', async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tv-startup-fallback-')), 'diagnostics.log');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const fallback = createBoundedStartupFallback(file, 1024);
  fallback.log('[startup] stage=entrypoint event=start elapsedMs=0.0');
  fallback.log('[startup] stage=entrypoint event=end elapsedMs=1.0');
  await fallback.flush();
  assert.match(fs.readFileSync(file, 'utf8'), /stage=entrypoint event=start/);
  fallback.log(`oversize=${'x'.repeat(1200)}`);
  await fallback.flush();
  assert.ok(fs.statSync(file).size <= 1024);
  fallback.clear();
  assert.equal(fs.existsSync(file), false);
});

test('archiveAndClear preserva diagnostico, limpa apenas fallback proprio e nao sobrescreve destino', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-startup-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  const destination = path.join(dir, 'logs', 'startup-lock-123.log');
  fallback.log('[startup] stage=single-instance-lock event=end elapsedMs=1.0');
  assert.equal(fallback.archiveAndClear(destination), true);
  assert.equal(fs.existsSync(path.join(dir, 'fallback.log')), false);
  assert.match(fs.readFileSync(destination, 'utf8'), /single-instance-lock/);

  const second = createBoundedStartupFallback(path.join(dir, 'fallback-2.log'));
  second.log('[startup] stage=other-instance');
  assert.equal(second.archiveAndClear(destination), true);
  assert.equal(fs.existsSync(path.join(dir, 'fallback-2.log')), false);
  assert.match(fs.readFileSync(destination, 'utf8'), /single-instance-lock/);
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'startup-lock-123-2.log'), 'utf8'), /other-instance/);
});

test('measureStartupSync registra duracao e preserva retorno e erro', () => {
  const logs = [];
  assert.equal(measureStartupSync('sync-test', (line) => logs.push(line), () => 42), 42);
  assert.match(logs[0], /stage=sync-test event=start/);
  assert.match(logs[1], /stage=sync-test event=end elapsedMs=/);

  const secretMessage = 'sensitive profile path';
  assert.throws(
    () => measureStartupSync('sync-error', (line) => logs.push(line), () => { throw new TypeError(secretMessage); }),
    (error) => error.message === secretMessage,
  );
  assert.match(logs.at(-1), /event=error .*errorName=TypeError/);
  assert.doesNotMatch(logs.at(-1), /sensitive profile path/);
});

test('observeStartupPromise retorna a mesma promise e propaga resolve/rejeicao', async () => {
  const logs = [];
  const resolved = Promise.resolve('ok');
  assert.equal(observeStartupPromise('async-ok', (line) => logs.push(line), resolved), resolved);
  assert.equal(await resolved, 'ok');

  const failure = new Error('must remain propagated');
  const rejected = Promise.reject(failure);
  assert.equal(observeStartupPromise('async-error', (line) => logs.push(line), rejected), rejected);
  await assert.rejects(rejected, (error) => error === failure);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(logs.some((line) => /stage=async-ok event=end/.test(line)));
  assert.ok(logs.some((line) => /stage=async-error event=error .*errorName=Error/.test(line)));
  assert.ok(logs.every((line) => !line.includes('must remain propagated')));
});

test('observeStartupSignal registra timeout sem bloquear e registra conclusao tardia', async () => {
  const logs = [];
  let complete;
  let unsubscribed = false;
  observeStartupSignal('signal-test', (line) => logs.push(line), (done) => {
    complete = done;
    return () => { unsubscribed = true; };
  }, 5);
  assert.match(logs[0], /event=start/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(logs.some((line) => /event=timeout .*timeoutMs=5/.test(line)));
  assert.equal(unsubscribed, true);
  complete();
  assert.equal(logs.some((line) => /event=end/.test(line)), false);
});

test('observePersistentStartupSignal conserva readiness tardia após timeout e limpa ao concluir', async () => {
  const logs = [];
  let complete;
  let listenerActive = false;
  const dispose = observePersistentStartupSignal('late-renderer-ready', (line) => logs.push(line), (done) => {
    listenerActive = true;
    complete = done;
    return () => { listenerActive = false; };
  }, 5);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(logs.some((line) => /stage=late-renderer-ready event=timeout/.test(line)));
  assert.equal(listenerActive, true, 'diagnostic timeout must not remove the readiness listener');
  complete();
  assert.equal(listenerActive, false);
  assert.ok(logs.some((line) => /stage=late-renderer-ready event=end .*late=true/.test(line)));
  dispose();
});

test('monotonicNowMs fornece timestamp monotono numerico', () => {
  const before = monotonicNowMs();
  const after = monotonicNowMs();
  assert.equal(typeof after, 'number');
  assert.ok(after >= before);
});

test('archiveAndClear pousa no proximo sufixo livre apos varias colisoes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-startup-archive-suffix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'startup-lock-123.log');
  fs.writeFileSync(dest, 'original\n');
  for (let n = 2; n <= 6; n += 1) {
    fs.writeFileSync(path.join(dir, `startup-lock-123-${n}.log`), `irmao-${n}\n`);
  }
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  fallback.log('[startup] stage=single-instance-lock event=end');
  assert.equal(fallback.archiveAndClear(dest), true);
  assert.equal(fs.existsSync(path.join(dir, 'fallback.log')), false);
  assert.match(fs.readFileSync(dest, 'utf8'), /original/);
  assert.match(fs.readFileSync(path.join(dir, 'startup-lock-123-6.log'), 'utf8'), /irmao-6/);
  assert.match(fs.readFileSync(path.join(dir, 'startup-lock-123-7.log'), 'utf8'), /single-instance-lock/);
});

test('archiveAndClear com destino ilegivel preserva a fonte e nao lanca', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-startup-archive-blocked-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  fallback.log('[startup] stage=single-instance-lock event=end');
  const destination = path.join(blocker, 'logs', 'startup-lock-123.log');
  assert.equal(fallback.archiveAndClear(destination), false);
  assert.match(fs.readFileSync(path.join(dir, 'fallback.log'), 'utf8'), /single-instance-lock/);
});

test('fallback ao estourar o teto reinicia apagando o historico e preserva a linha disparadora', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-overflow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emergency.log');
  const fallback = createBoundedStartupFallback(file, 1024);
  fallback.log('INICIO-' + 'a'.repeat(400));
  fallback.log('MEIO-' + 'b'.repeat(400));
  await fallback.flush();
  assert.match(fs.readFileSync(file, 'utf8'), /INICIO-/);
  fallback.log('CRITICO-' + 'c'.repeat(400));
  await fallback.flush();
  const content = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(content, /INICIO-/);
  assert.match(content, /CRITICO-c{100}/);
});

test('fallback preserva cabeca e cauda de linha longa acima do slice por linha', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-longline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emergency.log');
  const fallback = createBoundedStartupFallback(file, 16_384);
  fallback.log('Error: ' + 'm'.repeat(600) + ' CAUDA-MARCADOR');
  await fallback.flush();
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /Error: m{50}/);
  assert.match(content, /CAUDA-MARCADOR/);
  assert.match(content, /truncated/);
});

test('fallback segue junction plantado como componente do caminho para fora do TEMP de fixture', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-junction-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const linkDir = path.join(dir, 'linkdir');
  try {
    fs.symlinkSync(outside, linkDir, 'junction');
  } catch {
    return t.skip('junction nao suportado neste host');
  }
  const file = path.join(linkDir, 'televault-startup-diagnostics-4242.log');
  const fallback = createBoundedStartupFallback(file, 1024);
  fallback.log('linha de diagnostico');
  await fallback.flush();
  const landed = path.join(outside, 'televault-startup-diagnostics-4242.log');
  assert.equal(fs.existsSync(landed), true);
  assert.match(fs.readFileSync(landed, 'utf8'), /linha de diagnostico/);
});

test('fallback diante de symlink de arquivo plantado no caminho exato', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-symlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'alvo-fora.log');
  fs.writeFileSync(target, 'original\n');
  const link = path.join(dir, 'televault-startup-diagnostics-4242.log');
  try {
    fs.symlinkSync(target, link, 'file');
  } catch {
    return t.skip('symlink de arquivo indisponivel sem privilegio neste host');
  }
  const fallback = createBoundedStartupFallback(link, 1024);
  fallback.log('linha via link');
  await fallback.flush();
  assert.match(fs.readFileSync(target, 'utf8'), /original/);
  assert.match(fs.readFileSync(target, 'utf8'), /linha via link/);
});

test('fallback reutiliza arquivo pre-existente sem restringir permissoes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-perms-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emergency.log');
  fs.writeFileSync(file, 'velho\n');
  const modeBefore = fs.statSync(file).mode & 0o777;
  const fallback = createBoundedStartupFallback(file, 1024);
  fallback.log('novo');
  await fallback.flush();
  const content = fs.readFileSync(file, 'utf8');
  assert.match(content, /velho/);
  assert.match(content, /novo/);
  const modeAfter = fs.statSync(file).mode & 0o777;
  assert.equal(modeAfter, modeBefore);
});

test('fallback aplica o teto atraves de junction plantado truncando o destino', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-junction-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const linkDir = path.join(dir, 'linkdir');
  try {
    fs.symlinkSync(outside, linkDir, 'junction');
  } catch {
    return t.skip('junction nao suportado neste host');
  }
  const file = path.join(linkDir, 'emergency.log');
  const fallback = createBoundedStartupFallback(file, 1024);
  fallback.log('INICIO-' + 'a'.repeat(400));
  fallback.log('MEIO-' + 'b'.repeat(400));
  fallback.log('CRITICO-' + 'c'.repeat(400));
  await fallback.flush();
  const landed = path.join(outside, 'emergency.log');
  const content = fs.readFileSync(landed, 'utf8');
  assert.doesNotMatch(content, /INICIO-/);
  assert.match(content, /CRITICO-/);
  assert.ok(fs.statSync(landed).size <= 1024 + 512);
});

test('fallback neutraliza marcador de truncamento forjado na mensagem', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-marker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emergency.log');
  const fallback = createBoundedStartupFallback(file, 16_384);
  fallback.log('Error: ' + 'm'.repeat(200) + ' [...truncated...] ' + 'n'.repeat(400) + ' CAUDA-MARCADOR');
  await fallback.flush();
  const content = fs.readFileSync(file, 'utf8');
  const intactMarkers = content.match(/\[\.\.\.truncated\.\.\.\]/g) ?? [];
  assert.equal(intactMarkers.length, 1, `unica ocorrencia integra deve ser a fronteira real: ${JSON.stringify(content.slice(0, 200))}`);
  assert.match(content, /Error: m{50}/);
  assert.match(content, /CAUDA-MARCADOR/);
  const shortFile = path.join(dir, 'short.log');
  const shortFallback = createBoundedStartupFallback(shortFile, 16_384);
  shortFallback.log('curto [...truncated...] fim');
  await shortFallback.flush();
  const shortContent = fs.readFileSync(shortFile, 'utf8');
  assert.equal(shortContent.match(/\[\.\.\.truncated\.\.\.\]/g), null);
});

test('fallback de boot com pid reciclado soma ao diagnostico anterior e o clear do novo boot o remove', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-recycled-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'televault-startup-diagnostics-4242.log');
  const bootA = createBoundedStartupFallback(file);
  bootA.log('[startup] Falha critica do boot A');
  await bootA.flush();
  const bootB = createBoundedStartupFallback(file);
  bootB.log('[startup] linha inicial do boot B');
  await bootB.flush();
  const merged = fs.readFileSync(file, 'utf8');
  assert.match(merged, /Falha critica do boot A/);
  assert.match(merged, /linha inicial do boot B/);
  bootB.clear();
  assert.equal(fs.existsSync(file), false);
});

test('fallback com dois escritores sequenciais no mesmo pid soma dentro do teto e reinicia no overflow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-two-writers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emergency.log');
  const writerA = createBoundedStartupFallback(file);
  writerA.log('PRIMEIRO-' + 'a'.repeat(491));
  for (let i = 0; i < 9; i += 1) writerA.log('x'.repeat(500));
  await writerA.flush();
  const writerB = createBoundedStartupFallback(file);
  writerB.log('SEGUNDO-' + 'b'.repeat(492));
  for (let i = 0; i < 9; i += 1) writerB.log('y'.repeat(500));
  await writerB.flush();
  const merged = fs.readFileSync(file, 'utf8');
  assert.match(merged, /PRIMEIRO-/);
  assert.match(merged, /SEGUNDO-/);
  for (let i = 0; i < 14; i += 1) writerB.log('z'.repeat(500));
  await writerB.flush();
  const afterOverflow = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(afterOverflow, /PRIMEIRO-/);
  assert.match(afterOverflow, /z{100}/);
});

test('fallback recria com os mesmos bits de modo apos o clear no mesmo caminho', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-fallback-recreate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emergency.log');
  const fallback = createBoundedStartupFallback(file);
  fallback.log('antes do clear');
  await fallback.flush();
  fallback.clear();
  assert.equal(fs.existsSync(file), false);
  fallback.log('depois do clear');
  await fallback.flush();
  assert.match(fs.readFileSync(file, 'utf8'), /depois do clear/);
  const recreatedMode = fs.statSync(file).mode & 0o777;
  const control = path.join(dir, 'control.log');
  const controlFallback = createBoundedStartupFallback(control);
  controlFallback.log('controle');
  await controlFallback.flush();
  const controlMode = fs.statSync(control).mode & 0o777;
  assert.equal(recreatedMode, controlMode);
});

test('archiveAndClear com destino e sufixos -2..-100 ocupados falha sem sobrescrever e preserva a fonte', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-archive-exhausted-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'startup-lock-123.log');
  fs.writeFileSync(dest, 'semente-base\n');
  for (let n = 2; n <= 100; n += 1) {
    fs.writeFileSync(path.join(dir, `startup-lock-123-${n}.log`), `semente-${n}\n`);
  }
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  fallback.log('[startup] stage=single-instance-lock event=end');
  assert.equal(fallback.archiveAndClear(dest), false);
  assert.match(fs.readFileSync(path.join(dir, 'fallback.log'), 'utf8'), /single-instance-lock/);
  assert.match(fs.readFileSync(dest, 'utf8'), /semente-base/);
  assert.match(fs.readFileSync(path.join(dir, 'startup-lock-123-100.log'), 'utf8'), /semente-100/);
  assert.equal(fs.existsSync(path.join(dir, 'startup-lock-123-101.log')), false);
});

test('archiveAndClear pousa no sufixo -100 quando ele e o unico livre', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-archive-hundred-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'startup-lock-123.log');
  fs.writeFileSync(dest, 'semente-base\n');
  for (let n = 2; n <= 99; n += 1) {
    fs.writeFileSync(path.join(dir, `startup-lock-123-${n}.log`), `semente-${n}\n`);
  }
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  fallback.log('[startup] stage=single-instance-lock event=end');
  assert.equal(fallback.archiveAndClear(dest), true);
  assert.equal(fs.existsSync(path.join(dir, 'fallback.log')), false);
  assert.match(fs.readFileSync(path.join(dir, 'startup-lock-123-100.log'), 'utf8'), /single-instance-lock/);
  assert.match(fs.readFileSync(dest, 'utf8'), /semente-base/);
});

test('archiveAndClear com diretorio no sufixo -2 segue para o -3', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-archive-dir-sibling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'startup-lock-123.log');
  fs.writeFileSync(dest, 'original\n');
  fs.mkdirSync(path.join(dir, 'startup-lock-123-2.log'));
  const fallback = createBoundedStartupFallback(path.join(dir, 'fallback.log'));
  fallback.log('[startup] stage=single-instance-lock event=end');
  assert.equal(fallback.archiveAndClear(dest), true);
  assert.match(fs.readFileSync(path.join(dir, 'startup-lock-123-3.log'), 'utf8'), /single-instance-lock/);
  assert.match(fs.readFileSync(dest, 'utf8'), /original/);
  assert.equal(fs.statSync(path.join(dir, 'startup-lock-123-2.log')).isDirectory(), true);
});
