'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeContextPath, classifyContextItem, ContextPathLock } = require('../src/cfapi/context-actions');
const { normalizeSafeRelativePath } = require('../src/main/ipc/drive-actions');

test('normalização compartilhada aceita caminhos relativos e rejeita absolutos/traversal', () => {
  assert.equal(normalizeContextPath('docs\\arquivo.txt'), 'docs/arquivo.txt');
  assert.equal(normalizeSafeRelativePath('docs/arquivo.txt'), 'docs/arquivo.txt');
  for (const invalid of ['', '//server/share', 'C:\\temp\\x', '../secret', 'a/../b', 'a//b', 'a/./b', 'a' + String.fromCharCode(0) + 'b']) {
    assert.throws(() => normalizeContextPath(invalid), JSON.stringify(invalid));
  }
});

test('classificador usa índice e rejeita symlink no fallback de disco', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-context-classify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'folder'));
  fs.writeFileSync(path.join(root, 'file.txt'), 'ok');
  assert.equal(classifyContextItem(root, 'folder'), 'dir');
  assert.equal(classifyContextItem(root, 'file.txt'), 'file');
  assert.equal(classifyContextItem(root, 'virtual-dir', { get: () => ({ type: 'dir' }) }), 'dir');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'folder'), path.join(root, 'link'));
    assert.throws(() => classifyContextItem(root, 'link'), /Links simbólicos/);
    assert.throws(() => classifyContextItem(root, 'link', { get: () => ({ type: 'dir' }) }), /Links simbólicos/);
  }
});

test('menu interno oferece pin para pastas pelo mesmo action id', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-renderers.ts'), 'utf8');
  assert.ok(source.includes("{ id: 'pin', label: 'Manter pasta neste dispositivo'") && source.includes("act.onExecuteAction(entry, 'pin')"));
  assert.ok(source.includes("Excluir pasta do cofre"), 'folder menu exposes recursive delete');
  assert.ok(source.includes("{ id: 'deleteItem', label: 'Excluir do cofre'"), 'file menu exposes delete');
});

test('lock serializa caminhos iguais e ancestrais, mas permite caminhos disjuntos', async () => {
  const lock = new ContextPathLock();
  const events = [];
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const first = lock.run('folder', async () => { events.push('folder-start'); await hold; events.push('folder-end'); });
  await new Promise((resolve) => setImmediate(resolve));
  const child = lock.run('folder/child.txt', async () => { events.push('child'); });
  const sibling = lock.run('other/file.txt', async () => { events.push('sibling'); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(events.includes('sibling'));
  assert.ok(!events.includes('child'));
  release();
  await Promise.all([first, child, sibling]);
  assert.ok(events.indexOf('folder-end') < events.indexOf('child'));
});
