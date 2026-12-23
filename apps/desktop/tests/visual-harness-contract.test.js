'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DESKTOP = path.resolve(__dirname, '..');
const capturePath = path.join(DESKTOP, 'scripts', 'visual-capture.js');
const tokensPath = path.join(DESKTOP, 'scripts', 'token-conformance.js');
const capture = fs.readFileSync(capturePath, 'utf8');
const tokens = fs.readFileSync(tokensPath, 'utf8');

test('visual capture installs the fake bridge on window.api before renderer navigation', () => {
  assert.match(capture, /window\.api\s*=\s*new Proxy\(window\.api/);
  assert.doesNotMatch(capture, /return\s+new Proxy\(window\.api/);

  const injection = capture.indexOf('page.addInitScript(installFakeApi, st)');
  const navigation = capture.indexOf("page.goto('file://'", injection);
  assert.notEqual(injection, -1, 'fake bridge must be registered');
  assert.ok(navigation > injection, 'fake bridge must be registered before loading renderer');
});

test('visual capture waits for the initial screen before driving navigation', () => {
  const ready = capture.indexOf('await page.waitForFunction(() => Boolean(window.TeleVaultUI))');
  const visible = capture.indexOf("document.querySelectorAll('.screen')", ready);
  const navigation = capture.indexOf('if (screen.viaProfile)', ready);

  assert.notEqual(ready, -1, 'renderer namespace readiness must be checked');
  assert.ok(visible > ready, 'initial visible screen must be awaited after namespace creation');
  assert.ok(navigation > visible, 'navigation must not run before the first screen is visible');
  assert.match(capture, /timeout:\s*15000/);
});

test('visual scripts support an explicit installed Chromium executable', () => {
  assert.match(capture, /process\.env\.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH/);
  assert.match(tokens, /process\.env\.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH/);
  assert.match(capture, /executablePath:\s*process\.env\.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH/);
  assert.match(tokens, /executablePath:\s*process\.env\.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH/);
});
