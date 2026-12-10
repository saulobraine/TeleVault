'use strict';
// QA rigoroso do entrypoint standalone da CLI (Vektor): spawn real de
// `node scripts/televault-cli.js` com env limpo e perfis TEMP sintéticos.
// Nenhum perfil real é lido (APPDATA sintético); nenhuma rede é tocada porque
// os caminhos exercitados falham fechado antes de conectar.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DESKTOP_DIR = path.resolve(__dirname, '..');
const CLI_ENTRY = path.join(DESKTOP_DIR, 'scripts', 'televault-cli.js');

const STRIPPED_ENV = [
  'TELEVAULT_ELECTRON_BIN',
  'TELEVAULT_API_ID',
  'TELEVAULT_API_HASH',
  'TELEVAULT_SESSION',
  'TELEVAULT_MASTER_KEY',
  'TELEVAULT_CHANNEL_ID',
  'TELEVAULT_CHANNEL_HASH',
  'PORTABLE_EXECUTABLE_DIR',
];

function cleanEnv(appDataDir) {
  const env = { ...process.env, APPDATA: appDataDir };
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
}

function runCliChild(args, appDataDir) {
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: DESKTOP_DIR,
    env: cleanEnv(appDataDir),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function combinedOutput(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`;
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

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('--help imprime usage e sai 0 no entrypoint standalone (sem Electron)', () => {
  const dir = makeTemp('tv-cli-qa-help-');
  try {
    const result = runCliChild(['--help'], path.join(dir, 'appdata'));
    const output = combinedOutput(result);
    assert.equal(result.status, 0, `--help deveria sair 0; saída: ${output}`);
    for (const command of ['upload', 'download', 'ls', 'sync', 'sync-bidirectional']) {
      assert.match(output, new RegExp(command), `usage deve listar ${command}`);
    }
    assert.match(output, /--data-dir/, 'usage deve documentar --data-dir');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sem args imprime usage mencionando sync-bidirectional e sai diferente de 0', () => {
  const dir = makeTemp('tv-cli-qa-noargs-');
  try {
    const result = runCliChild([], path.join(dir, 'appdata'));
    const output = combinedOutput(result);
    assert.notEqual(result.status, 0, 'sem comando não pode sair 0');
    assert.match(output, /sync-bidirectional/, `usage deveria citar sync-bidirectional; saída: ${output}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preview standalone sem credenciais falha fechado e não muta raiz nem data-dir', () => {
  const dir = makeTemp('tv-cli-qa-preview-');
  const appDataDir = path.join(dir, 'appdata');
  const dataDir = path.join(dir, 'data');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(path.join(rootDir, 'sub'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'synthetic-a');
  fs.writeFileSync(path.join(rootDir, 'sub', 'b.txt'), 'synthetic-b');
  try {
    const before = snapshotDir(rootDir);
    const result = runCliChild(
      ['--data-dir', dataDir, 'sync-bidirectional', rootDir, '--all'],
      appDataDir,
    );
    const output = combinedOutput(result);
    assert.equal(result.status, 1, `preview sem perfil deveria falhar fechado; saída: ${output}`);
    assert.match(output, /headless-profile|config-read-failed|perfil/i);
    assert.deepEqual(snapshotDir(rootDir), before, 'a raiz não pode mudar num preview que falhou');
    assert.deepEqual(fs.readdirSync(dataDir), [], 'data-dir TEMP deve continuar vazio');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preview standalone com raiz inexistente falha fechado sem criar nada', () => {
  const dir = makeTemp('tv-cli-qa-noroot-');
  const missingRoot = path.join(dir, 'nao-existe');
  try {
    const before = fs.readdirSync(dir).sort();
    const result = runCliChild(
      ['--data-dir', path.join(dir, 'data'), 'sync-bidirectional', missingRoot, '--all'],
      path.join(dir, 'appdata'),
    );
    const output = combinedOutput(result);
    assert.equal(result.status, 1, `raiz inexistente deveria falhar; saída: ${output}`);
    // P1-3 fail-fast: o gate de snapshots roda antes de runCli/createRuntime,
    // logo a raiz inexistente falha na prova safe-local dos indices primeiro.
    assert.match(output, /sync-root-not-safe-local|sem prova safe-local/);
    assert.equal(fs.existsSync(missingRoot), false, 'a raiz inexistente não pode ser criada');
    assert.deepEqual(fs.readdirSync(dir).sort(), before, 'nada pode ser criado no TEMP');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload standalone sem credenciais sai 1 antes de conectar e sem criar arquivos', () => {
  const dir = makeTemp('tv-cli-qa-nocreds-');
  const dataDir = path.join(dir, 'data');
  const srcFile = path.join(dir, 'src.txt');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(srcFile, 'synthetic');
  try {
    const result = runCliChild(
      ['--data-dir', dataDir, 'upload', srcFile, '/vps/src.txt'],
      path.join(dir, 'appdata'),
    );
    const output = combinedOutput(result);
    assert.equal(result.status, 1, `sem credenciais deveria sair 1; saída: ${output}`);
    assert.match(output, /Credenciais ausentes/);
    assert.deepEqual(fs.readdirSync(dataDir), [], 'data-dir TEMP deve continuar vazio');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--direction inválido sai 1 antes de qualquer ação', () => {
  const dir = makeTemp('tv-cli-qa-baddir-');
  const rootDir = path.join(dir, 'root');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'a.txt'), 'synthetic');
  try {
    const before = snapshotDir(rootDir);
    const result = runCliChild(
      ['--data-dir', path.join(dir, 'data'), 'sync-bidirectional', rootDir, '--all', '--direction', 'bogus'],
      path.join(dir, 'appdata'),
    );
    const output = combinedOutput(result);
    assert.equal(result.status, 1, `--direction bogus deveria sair 1; saída: ${output}`);
    assert.match(output, /--direction/);
    assert.deepEqual(snapshotDir(rootDir), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
