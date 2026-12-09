'use strict';
// IPC contract: every preload invoke channel has exactly one main
// registration and vice versa, and no literal raw ipc.handle remains
// anywhere in src/main (registerEnveloped is the only handle site allowed).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const desktopRoot = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(desktopRoot, rel), 'utf8');

function preloadInvokeChannels() {
  const src = read('preload.ts');
  const block = src.slice(src.indexOf('INVOKE_CHANNELS'), src.indexOf(']);', src.indexOf('INVOKE_CHANNELS')));
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

function channelsInSource(src) {
  const names = new Set();
  for (const m of src.matchAll(/register\(\s*'([^']+)'/g)) names.add(m[1]);
  for (const m of src.matchAll(/registerEnveloped\(\s*[^,]+,\s*'([^']+)'/g)) names.add(m[1]);
  for (const m of src.matchAll(/\.handle\(\s*'([^']+)'/g)) names.add(m[1]);
  return names;
}

function listMainTsFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.ts')) found.push(full);
    }
  };
  walk(path.join(root, 'src/main'));
  return found.sort();
}

function mainRegistrations(root = desktopRoot) {
  const names = new Set();
  for (const file of listMainTsFiles(root)) {
    for (const name of channelsInSource(fs.readFileSync(file, 'utf8'))) names.add(name);
  }
  return names;
}

function rawLiteralHandles(root = desktopRoot) {
  const found = [];
  for (const file of listMainTsFiles(root)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\.handle\(\s*'([^']+)'/g)) found.push(rel + ':' + m[1]);
  }
  return found.sort();
}

function makeFixtureTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-contract-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return root;
}

test('preload invoke channels e registros main casam nos dois sentidos', () => {
  const preload = preloadInvokeChannels();
  const registered = mainRegistrations();
  const missingInMain = preload.filter((c) => !registered.has(c));
  const missingInPreload = [...registered].filter((c) => !preload.includes(c));
  assert.deepEqual(missingInMain, [], 'canais do preload sem registro no main');
  assert.deepEqual(missingInPreload, [], 'registros no main sem canal no preload');
});

test('nenhum ipc.handle literal cru resta em src/main (so via registerEnveloped)', () => {
  assert.deepEqual(rawLiteralHandles(), []);
});

test('varredura acha handle cru e registro em outro arquivo do main', () => {
  const root = makeFixtureTree({
    'src/main/ipc/ipc-handlers.ts': 'export const limpo = true;\n',
    'src/main/other-main.ts': "ipcMain.handle('canalFantasma', async () => ({ ok: true }));\n",
  });
  try {
    assert.deepEqual(rawLiteralHandles(root), ['src/main/other-main.ts:canalFantasma']);
    assert.ok(mainRegistrations(root).has('canalFantasma'), 'parse de registros varre todo o src/main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parse reconhece o formato direto registerEnveloped(ipc, canal)', () => {
  const names = channelsInSource("registerEnveloped(ipc, 'canalDiretoFantasma', handler, log);\n");
  assert.ok(names.has('canalDiretoFantasma'));
});
