'use strict';
// Regression: the packaged build showed the native window frame on top of the
// custom titlebar (index.html <header class="titlebar">) — two headers stacked.
// The BrowserWindow was created without `frame: false` and with
// `titleBarStyle: 'default'` on Windows, which forces the native frame back.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { buildWindowOptions } = require(path.join(ROOT, 'src/main/window-options.js'));

const base = {
  icon: 'C:\\app\\assets\\icon.ico',
  preload: 'C:\\app\\preload.js',
};

test('Windows window is frameless so the custom titlebar is the only header', () => {
  const options = buildWindowOptions(base, 'win32');
  assert.equal(options.frame, false);
});

test('Windows never asks for the native title bar style', () => {
  const options = buildWindowOptions(base, 'win32');
  assert.equal(options.titleBarStyle, undefined, "'default' restores the native frame on Windows");
});

test('the default application menu is removed or hidden', () => {
  const options = buildWindowOptions(base, 'win32');
  assert.equal(options.autoHideMenuBar, true);
});

test('existing window geometry and preload are preserved', () => {
  const options = buildWindowOptions(base, 'win32');
  assert.equal(options.width, 1200);
  assert.equal(options.height, 800);
  assert.equal(options.minWidth, 900);
  assert.equal(options.minHeight, 600);
  assert.equal(options.show, false);
  assert.equal(options.icon, base.icon);
  assert.equal(options.webPreferences.preload, base.preload);
  assert.equal(options.webPreferences.contextIsolation, true);
  assert.equal(options.webPreferences.sandbox, true);
  assert.equal(options.webPreferences.nodeIntegration, false);
  assert.equal(options.webPreferences.spellcheck, false);
});

test('linux keeps inset traffic lights', () => {
  const options = buildWindowOptions(base, 'linux');
  assert.equal(options.titleBarStyle, 'hiddenInset');
  assert.equal(options.frame, false);
});

test('options are plain data: no BrowserWindow is constructed', () => {
  const options = buildWindowOptions(base, 'win32');
  assert.equal(typeof options, 'object');
  assert.equal(Object.getPrototypeOf(options), Object.prototype);
});

test('preload path is derived from the app directory, not hardcoded', () => {
  const options = buildWindowOptions(
    { ...base, preload: 'D:\\other\\preload.js' },
    'win32',
  );
  assert.equal(options.webPreferences.preload, 'D:\\other\\preload.js');
});
