'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const desktopRoot = path.join(__dirname, '..');
// Normalize CRLF->LF: windows-latest checkouts materialize CRLF; [^\n] below
// would swallow \r and multi-line regexes stay EOL-sensitive (cf. #144).
const normalizeEol = (text) => text.replace(/\r\n/g, '\n');
const read = (relativePath) => normalizeEol(fs.readFileSync(path.join(desktopRoot, relativePath), 'utf8'));

test('statusbar GitHub link is accessible, click-only, and opens a fixed allowlisted URL', () => {
  const html = read('renderer/index.html');
  const css = read('renderer/style.css');
  const app = read('renderer/app.ts');
  const preload = read('preload.ts');
  const ipcHandlers = read('src/main/ipc/ipc-handlers.ts');

  assert.match(html, /<span id="statusSyncText">SINCRONIA ESTÁVEL<\/span>\s*<button[^>]*id="githubProfileLink"[^>]*aria-label="GitHub \(abre no navegador externo\)"[^>]*>GitHub<\/button>/);
  assert.match(css, /\.sb-github-link\s*\{[^}]*text-decoration:\s*underline/s);
  assert.match(css, /\.sb-github-link:focus-visible\s*\{/);
  assert.match(css, /@media \(max-width:\s*720px\)\s*\{[^}]*\.statusbar[^}]*flex-wrap:\s*wrap/s);
  assert.match(app, /githubProfileLink[^\n]*addEventListener\('click',\s*\(\)\s*=>\s*\{\s*void this\._ipc\.call\(null,\s*'openGithubProfile'\);/);
  assert.match(preload, /'openGithubProfile'/);
  assert.match(ipcHandlers, /register\('openGithubProfile',\s*async\s*\(\)\s*=>\s*\{\s*await shell\.openExternal\('https:\/\/github\.com\/saulobraine'\);/);
});
