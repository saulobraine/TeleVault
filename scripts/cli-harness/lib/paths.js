'use strict';
// Harness path/env helpers. Resolves the desktop app dir by walking up from
// this file (repo layout: <root>/scripts/cli-harness/lib -> <root>/apps/desktop)
// or via TELEVAULT_DESKTOP_DIR when the harness runs from a staging copy.
// All state lives in per-run TEMP dirs; no real profile is ever read.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function looksLikeDesktop(dir) {
  return fs.existsSync(path.join(dir, 'src', 'cli', 'upload-core.js'))
    && fs.existsSync(path.join(dir, 'scripts', 'televault-cli.js'));
}

function findDesktopDir(startDir) {
  if (process.env.TELEVAULT_DESKTOP_DIR) {
    const override = path.resolve(process.env.TELEVAULT_DESKTOP_DIR);
    if (looksLikeDesktop(override)) return override;
    throw new Error('TELEVAULT_DESKTOP_DIR nao aponta para apps/desktop: ' + override);
  }
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, 'apps', 'desktop');
    if (looksLikeDesktop(candidate)) return candidate;
    if (looksLikeDesktop(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('apps/desktop nao encontrado a partir de ' + startDir);
}

const DESKTOP_DIR = findDesktopDir(__dirname);
const ENTRYPOINT = path.join(DESKTOP_DIR, 'scripts', 'televault-cli.js');

function loadDesktopModule(relativePath) {
  return require(path.join(DESKTOP_DIR, relativePath));
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function snapshotDir(rootDir) {
  const snapshot = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(full);
        snapshot.set(path.relative(rootDir, full), {
          size: bytes.length,
          sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        });
      }
    }
  };
  walk(rootDir);
  return snapshot;
}

function snapshotsEqual(left, right) {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    const other = right.get(key);
    if (!other || other.size !== value.size || other.sha256 !== value.sha256) return false;
  }
  return true;
}

const STRIPPED_ENV = [
  'TELEVAULT_ELECTRON_BIN',
  'TELEVAULT_API_ID',
  'TELEVAULT_API_HASH',
  'TELEVAULT_SESSION',
  'TELEVAULT_MASTER_KEY',
  'TELEVAULT_SAFE_OPEN_HELPER',
  'TELEVAULT_CHANNEL_ID',
  'TELEVAULT_CHANNEL_HASH',
  'PORTABLE_EXECUTABLE_DIR',
];

function cleanEnv(appDataDir) {
  const env = { ...process.env, APPDATA: appDataDir };
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  if (predicate()) return true;
  throw new Error('timeout esperando ' + (label || 'predicado') + ' em ' + timeoutMs + 'ms');
}

module.exports = {
  DESKTOP_DIR,
  ENTRYPOINT,
  loadDesktopModule,
  makeTempDir,
  removeDir,
  snapshotDir,
  snapshotsEqual,
  cleanEnv,
  sleep,
  waitFor,
};
