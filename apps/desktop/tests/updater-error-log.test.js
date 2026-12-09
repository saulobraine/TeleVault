'use strict';
// handleUpdateError: the log line must carry the full raw diagnostic for
// support, while the UI status payload stays on the sanitized short text.
const test = require('node:test');
const assert = require('node:assert/strict');

const { AutoUpdaterService } = require('../src/updater');

test('handleUpdateError registra o erro cru completo no log e mantem o payload da UI sanitizado', () => {
  const svc = Object.create(AutoUpdaterService.prototype);
  const logs = [];
  const statuses = [];
  svc._log = (line) => logs.push(String(line));
  svc._onStatus = (status) => statuses.push({ ...status });
  svc._currentStatus = { state: 'idle', version: null, error: null };

  const raw = '<html><body>Request failed 500 for https://github.com/owner/repo/releases/atom.xml'
    + ' at C:\\Users\\secret\\TeleVault\\' + 'x'.repeat(220) + '</body></html>';
  const err = new Error(raw);
  svc.handleUpdateError(err);

  const last = statuses.at(-1);
  assert.equal(last.state, 'error');
  assert.equal(last.error, svc.sanitizeError(err), 'payload da UI segue o texto sanitizado de sempre');
  assert.ok(!last.error.includes('<body>'), 'tags nao chegam a UI');
  assert.ok(last.error.length <= 200, 'payload da UI segue truncado');
  assert.ok(logs.some((line) => line.includes(raw)), 'log de suporte carrega o diagnostico completo: ' + JSON.stringify(logs));
});
