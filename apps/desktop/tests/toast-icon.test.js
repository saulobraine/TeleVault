'use strict';

// Regressao: a CSP do renderer (style-src 'self') bloqueia <style> injetado em
// runtime. O Toaster deve usar a folha externa e o SVG do icone deve ter
// width/height explicitos (senao cai no default 300x150 = "icone enorme").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'toast.js'), 'utf8');

function makeNode(tag) {
  return {
    tagName: tag,
    className: '',
    children: [],
    attributes: {},
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(key, value) { this.attributes[key] = String(value); },
    remove() {},
    classList: { add() {}, remove() {} },
  };
}

test('Toaster nao injeta <style> (CSP) e o icone mede 16px', () => {
  const head = makeNode('head');
  const body = makeNode('body');
  const sandbox = {
    document: {
      head,
      body,
      createElement: (tag) => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
    },
    window: { requestAnimationFrame: (fn) => fn() },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  const toaster = new sandbox.TeleVaultUI.Toaster();
  toaster.push('ok', 'success');

  assert.equal(head.children.length, 0, 'nao deve injetar <style> em runtime');
  const root = body.children.find((child) => child.className === 'tv-toaster');
  assert.ok(root, 'toaster anexado ao body');
  const icon = root.children[0].children[0];
  assert.equal(icon.attributes.width, '16');
  assert.equal(icon.attributes.height, '16');
  assert.equal(icon.attributes.class, 'tv-toast__ico');
});
