'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtemp, rm, mkdir, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Engine } = require('../src/engine');

async function createTestEngine(t, config = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tv-rt-opts-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const engine = new Engine({
    dataDir: dir,
    rclonePath: path.join(dir, 'rclone.exe'),
    config,
  });
  t.after(async () => { await engine.shutdown().catch(() => {}); });

  await engine.vaultConfigurar({ password: 'senha-teste-realtime' });
  await engine._startServer();
  return { engine, dir };
}

function attachMounterSpy(engine, { initialLetter = null, initialMode = null } = {}) {
  const calls = [];
  engine.mounter.letter = initialLetter;
  engine.mounter.mode = initialMode;

  let nativeRunning = Boolean(initialLetter);
  let syncRootPath = path.join(engine.dataDir, 'TeleVault');
  engine.setNativeMount({
    get running() { return nativeRunning; },
    get syncRootPath() { return syncRootPath; },
    setSyncRootPath(next) { syncRootPath = next; },
    async start() {
      calls.push({
        op: 'mount',
        opts: {
          letter: engine.config.letraPreferida || engine.config.letter || 'T',
          cacheSizeGB: engine.config.cacheSizeGB || 10,
        },
        cacheDir: engine.mounter.cacheDir,
      });
      nativeRunning = true;
      return true;
    },
    async stop() {
      if (nativeRunning || engine.mounter.letter) {
        calls.push({ op: 'unmount', letter: engine.mounter.letter });
      }
      nativeRunning = false;
    },
  });

  engine.mounter.mount = async (opts) => {
    calls.push({ op: 'mount', opts: { ...opts }, cacheDir: engine.mounter.cacheDir });
    engine.mounter.letter = opts.letter || 'T';
    engine.mounter.mode = opts.mode || opts.modoMontagem || 'rclone';
    return { letter: engine.mounter.letter, mode: engine.mounter.mode };
  };

  engine.mounter.unmount = async () => {
    engine.mounter.letter = null;
    engine.mounter.mode = null;
  };

  if (initialLetter) engine.status = 'montado';
  return calls;
}

test('(a) saveOptions com transfersSimultaneas atualiza server.setMaxUploads em tempo real', async (t) => {
  const { engine } = await createTestEngine(t, { transfersSimultaneas: 2 });

  const setMaxCalls = [];
  const origSetMax = engine.server.setMaxUploads.bind(engine.server);
  engine.server.setMaxUploads = (n) => {
    setMaxCalls.push(n);
    return origSetMax(n);
  };

  await engine.saveOptions({ transfersSimultaneas: 7 });
  assert.deepEqual(setMaxCalls, [7]);
  assert.equal(engine.config.transfersSimultaneas, 7);
});

test('(b) alterar opcoes de montagem com disco ja montado dispara remontagem automatica imediata (unmount + mount) com nova configuracao', async (t) => {
  const { engine, dir } = await createTestEngine(t, { cacheSizeGB: 10, letter: 'T' });
  const calls = attachMounterSpy(engine, { initialLetter: 'T', initialMode: 'rclone' });
  const novoCache = path.join(dir, 'cache-novo');

  await engine.saveOptions({
    cacheMaxGb: 25,
    pastaCache: novoCache,
    letraPreferida: 'Z',
    modoMontagem: 'webdav',
  });

  // Permite microtasks assíncronas concluírem caso saveOptions dispare remontagem sem bloquear o retorno síncrono
  await new Promise((r) => setTimeout(r, 30));

  const unmountIdx = calls.findIndex((c) => c.op === 'unmount');
  const mountIdx = calls.findIndex((c) => c.op === 'mount');
  assert.ok(unmountIdx >= 0, 'Deve chamar unmount ao alterar opções de montagem com disco montado');
  assert.ok(mountIdx > unmountIdx, 'Deve chamar mount após unmount para remontar com a nova configuração');

  const mountCall = calls[mountIdx];
  assert.equal(mountCall.opts.letter, 'Z');
  assert.equal(mountCall.opts.cacheSizeGB, 25);
  assert.equal(mountCall.cacheDir, novoCache);
});

test('(c) alterar autoMount para true estando conectado/desbloqueado e desmontado dispara montagem imediata', async (t) => {
  const { engine } = await createTestEngine(t, { autoMount: false, letter: 'T' });
  engine.status = 'conectado';
  engine.user = { id: 1, firstName: 'Teste' };
  const calls = attachMounterSpy(engine, { initialLetter: null });

  await engine.saveOptions({ autoMount: true });
  await new Promise((r) => setTimeout(r, 30));

  const mountCalls = calls.filter((c) => c.op === 'mount');
  assert.equal(mountCalls.length, 1, 'Deve disparar montagem imediata quando autoMount muda para true estando conectado/desbloqueado e desmontado');
  assert.equal(engine.status, 'montado');
});

test('(d) alterar pastaCache com cache antigo move/reaponta arquivos e estado sem perder dados', async (t) => {
  const { engine, dir } = await createTestEngine(t, { letter: 'T' });
  const oldCache = engine.mounter.cacheDir;
  const vfsDir = path.join(oldCache, 'vfsMeta', 'test-remote');
  await mkdir(vfsDir, { recursive: true });
  await writeFile(path.join(vfsDir, 'dirty-item.json'), JSON.stringify({ Dirty: true, path: '/doc.txt' }));

  const calls = attachMounterSpy(engine, { initialLetter: 'T', initialMode: 'rclone' });
  const newCache = path.join(dir, 'cache-migrado');

  await engine.saveOptions({ pastaCache: newCache });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(engine.mounter.cacheDir, newCache, 'mounter.cacheDir deve apontar para o novo pastaCache');
  assert.equal(
    fs.existsSync(path.join(newCache, 'vfsMeta', 'test-remote', 'dirty-item.json')),
    true,
    'Arquivos do cache antigo devem ser movidos/preservados no novo pastaCache'
  );
  assert.ok(calls.some((c) => c.op === 'unmount') && calls.some((c) => c.op === 'mount'), 'Deve remontar ao trocar pastaCache com unidade montada');
});
