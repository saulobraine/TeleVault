'use strict';
// Regressão #151 (diagnóstico GitOps): o timer do settle H3 tinha unref() —
// no processo-filho (harness spawn, sem outras handles vivas) o event loop
// resolvia antes dos 250ms e o worker nascia cancelledByParent (51 idênticos,
// fail 0). Contrato: o settle mantém o loop vivo até rejeitar nomeado; o
// watchdog H1 passa pelo mesmo teste de decisão (timer único vivo).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function runChild(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); });
    const guard = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.on('exit', (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal, out, err });
    });
  });
}

const libPath = path.join(__dirname, '..', 'scripts', 'televault-cli.js');

test('filho: settle H3 com erro tardio rejeita nomeado em vez de o loop morrer calado', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-unref-settle-'));
  const badPath = path.join(dir, 'nope', 'x.bin');
  const script = `
    const fs = require('node:fs');
    const { writeChunksWithBackpressure } = require(${JSON.stringify(libPath)});
    async function* gen() { yield Buffer.alloc(2048); yield Buffer.alloc(2048); yield Buffer.alloc(2048); }
    (async () => {
      const bad = fs.createWriteStream(${JSON.stringify(badPath)});
      try {
        await writeChunksWithBackpressure(bad, gen());
        console.log('RESOLVED_UNEXPECTED');
      } catch (e) {
        console.log('REJECTED:' + (e.code || e.message));
      }
      console.log('SETTLED_DONE');
    })();
  `;
  try {
    const { code, signal, out } = await runChild(script);
    assert.equal(signal, null, 'filho não pode morrer por sinal');
    assert.equal(code, 0, 'filho deve terminar limpo após o settle');
    assert.match(out, /REJECTED:ENOENT/, `settle deve rejeitar com o erro nomeado; saída: ${out}`);
    assert.match(out, /SETTLED_DONE/, 'filho só termina depois do settle');
    assert.doesNotMatch(out, /RESOLVED_UNEXPECTED/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('filho: watchdog H1 com fonte muda rejeita EDLIDLE com o timer como única handle', { timeout: 30000 }, async () => {
  const script = `
    const { writeChunksWithBackpressure } = require(${JSON.stringify(libPath)});
    const { Writable } = require('node:stream');
    const sink = new Writable({ write(_c, _e, cb) { cb(); } });
    async function* gen() {
      yield Buffer.alloc(16);
      await new Promise(() => {}); // fonte muda: só o timer do watchdog segura o loop
    }
    (async () => {
      try {
        await writeChunksWithBackpressure(sink, gen(), 300, '/silencioso.bin');
        console.log('RESOLVED_UNEXPECTED');
      } catch (e) {
        console.log('REJECTED:' + (e.code || e.message));
      }
      console.log('SETTLED_DONE');
    })();
  `;
  const { code, signal, out } = await runChild(script);
  assert.equal(signal, null, 'filho não pode morrer por sinal');
  assert.equal(code, 0, 'filho deve terminar limpo após o watchdog');
  assert.match(out, /REJECTED:EDLIDLE/, `watchdog deve rejeitar EDLIDLE; saída: ${out}`);
  assert.match(out, /SETTLED_DONE/, 'filho só termina depois do watchdog disparar');
  assert.doesNotMatch(out, /RESOLVED_UNEXPECTED/);
});
