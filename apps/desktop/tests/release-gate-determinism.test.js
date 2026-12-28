'use strict';

/**
 * Regressão do gate de release.
 *
 * O job "Build & Attach Windows Artifacts" rodava a suíte inteira (2065 testes)
 * com --test-concurrency=4 num runner lento. Três dispatches seguidos
 * (v1.4.0-dev.77/78/79) saíram SEM assets: flakes de timing diferentes em cada
 * execução (cfapi-watcher create-vs-change, índice-lock-busy no probe
 * multiprocess, idle timeout do upload-bridge, heartbeat cobrindo
 * flushQueuedOrphanParts) derrubavam o build antes do empacotamento.
 *
 * A medição local provou que --test-concurrency=1 não resolve: a suíte levou
 * 403s e ainda falhou (ENOTEMPTY no rmdir do diretório de heartbeat).
 *
 * Contrato fixado aqui:
 *  - o release roda um gate determinístico (npm run test:release) com os testes
 *    críticos de build/packaging;
 *  - o release NÃO roda a suíte completa;
 *  - npm test (usado pelo ci.yml) continua rodando a suíte completa, então não
 *    há perda de cobertura.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DESKTOP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');

const CRITICAL_TEST_FILES = [
  'tests/packaging-assets.test.js',
  'tests/portable-rclone-path.test.js',
  'tests/updater-prerelease.test.js',
  'tests/release-gate-determinism.test.js',
];

// Arquivos que já derrubaram o job de release por timing. Não podem voltar ao
// gate de release: eles pertencem ao CI, que roda a suíte completa.
const FLAKY_UNDER_LOAD = [
  'cfapi-watcher.test.js',
  'cli-indexstore-multiprocess-probe.test.js',
  'p0-put-active-send-progress.test.js',
  'put-progress-heartbeat.test.js',
];

function releaseWorkflow() {
  return fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
}

function desktopPackage() {
  return JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
}

test('release.yml não roda a suíte completa (npm test) no job de build', () => {
  const yml = releaseWorkflow();
  assert.doesNotMatch(
    yml,
    /\bnpm test\b/,
    'a suíte inteira é responsabilidade do ci.yml; no release ela derruba o build por flakes de timing',
  );
});

test('release.yml roda o gate determinístico npm run test:release', () => {
  const yml = releaseWorkflow();
  assert.match(yml, /npm run test:release/);
});

test('test:release existe e é anterior ao empacotamento no workflow', () => {
  const pkg = desktopPackage();
  const script = pkg.scripts['test:release'];
  assert.ok(script, 'package.json precisa do script test:release');
  assert.match(script, /npm run compile/, 'o gate precisa compilar o TypeScript antes de testar');

  const yml = releaseWorkflow();
  const gateAt = yml.indexOf('npm run test:release');
  const packAt = yml.indexOf('electron-builder', gateAt);
  assert.ok(gateAt >= 0 && packAt > gateAt, 'o gate precisa rodar antes do electron-builder');
});

test('test:release lista todos os testes críticos e cada um existe em disco', () => {
  const script = desktopPackage().scripts['test:release'];
  for (const file of CRITICAL_TEST_FILES) {
    assert.ok(script.includes(file), `test:release precisa rodar ${file}`);
    assert.ok(fs.existsSync(path.join(DESKTOP_ROOT, file)), `${file} não existe`);
  }
});

test('test:release não usa concorrência paralela', () => {
  const script = desktopPackage().scripts['test:release'];
  assert.match(script, /--test-concurrency=1/);
  assert.doesNotMatch(script, /--test-concurrency=[2-9]/);
});

test('test:release não inclui os testes que já derrubaram o release por timing', () => {
  const script = desktopPackage().scripts['test:release'];
  for (const flaky of FLAKY_UNDER_LOAD) {
    assert.ok(!script.includes(flaky), `${flaky} não pode entrar no gate de release`);
  }
});

test('npm test continua rodando a suíte completa (cobertura preservada no CI)', () => {
  const script = desktopPackage().scripts.test;
  assert.match(script, /tests\/\*\*\/\*\.test\.js/, 'npm test precisa seguir rodando a suíte inteira');
});
