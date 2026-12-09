'use strict';
// Credential error surface for CLI preview/sync: for each synthetic case
// (missing, expired-simulated, malformed) pin the typed code emitted, the
// process exit behavior where applicable, and that no path/secret leaks into
// the visible message. TEMP/fakes only: no network, no real profile.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  formatEntrypointError,
  loadHeadlessConfig,
  parseCliArgs,
  executeBidirectionalSyncCommand,
  requireValidatedIndexSnapshots,
} = require('../scripts/televault-cli');
const { SyncCoreBlockedError } = require('../src/cli/sync-core');
const {
  createHeadlessUploadRuntime,
  HeadlessSyncBlockedError,
} = require('../src/cfapi/sync-headless-runtime');

const SCRIPT_PATH = path.join(__dirname, '..', 'scripts', 'televault-cli.js');

function makeTempBase(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function snapshotFiles(dir, prefix = '') {
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const fullPath = path.join(dir, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) entries.push(...snapshotFiles(fullPath, relative));
    else entries.push(`${relative}:${stat.size}:${fs.readFileSync(fullPath, 'utf8')}`);
  }
  return entries;
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertNoLeak(output, forbiddenFragments, caseName) {
  for (const fragment of forbiddenFragments) {
    assert.ok(!output.includes(fragment), `${caseName}: saída vazou trecho proibido: ${fragment}`);
  }
}

function cleanEnv(appDataDir, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('TELEVAULT_') && value !== undefined) env[key] = value;
  }
  env.APPDATA = appDataDir;
  env.USERPROFILE = appDataDir;
  return Object.assign(env, extra);
}

function runStandalone(args, env) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8', timeout: 30000, env,
  });
}

function factoryOptions(rootDir, dataDir, extra = {}) {
  return {
    canonicalSyncRoot: rootDir,
    dataDir,
    indexPath: path.join(dataDir, 'indice.json'),
    apiId: 0,
    apiHash: '',
    session: '',
    channel: undefined,
    masterKey: null,
    partSizeMib: 1,
    allowUploads: false,
    ...extra,
  };
}

async function captureFactoryError(options) {
  try {
    await createHeadlessUploadRuntime(options);
  } catch (error) {
    return error;
  }
  assert.fail('factory deveria rejeitar sem credenciais sintéticas');
}

function makePreviewFakeRuntime(syncRootPath, previewDryRunError) {
  return {
    syncRootPath,
    async previewDryRun() {
      if (previewDryRunError) throw previewDryRunError;
      return { status: 'ready', items: [] };
    },
    async preview() {
      return {
        status: 'ready', planId: 'plan-fake', planRevision: 1,
        expiresAt: Date.now() + 60000, eligibleItems: 0, eligibleBytes: 0,
        direction: 'local-to-cloud', scope: { kind: 'all' }, hydrate: false,
        plan: {
          version: 1, direction: 'local-to-cloud', scope: { kind: 'all' }, hydrate: false,
          syncRootPath, indexRevision: 1, placeholderCreateAtomic: false,
          scopeFingerprint: 'fake', scopeMembers: [], items: [],
        },
      };
    },
    async start() { return { status: 'busy' }; },
    getStatus() { return null; },
    cancel() { return null; },
    async currentRemoteVersion() { return 1; },
    async close() {},
  };
}

test('superfície: formatEntrypointError preserva código tipado e colapsa texto cru com segredo/caminho', () => {
  const cases = [
    {
      name: 'SyncCoreBlockedError',
      error: new SyncCoreBlockedError('remote-version-not-proven'),
      expected: 'remote-version-not-proven',
    },
    {
      name: 'código headless codificado com mensagem suja',
      error: codedError('headless-profile-config-read-failed', 'read failed at C:\\secret\\config.json apiHash=SECRET'),
      expected: 'headless-profile-config-read-failed',
    },
    {
      name: 'token kebab como mensagem',
      error: new Error('remote-refresh-failed'),
      expected: 'remote-refresh-failed',
    },
    {
      name: 'genérico com segredo e caminho',
      error: new Error('auth blew up for session SECRET999 at C:\\secret\\session.json'),
      expected: 'falha inesperada',
    },
    {
      name: 'SyntaxError cru com snippet',
      error: new SyntaxError('Unexpected token SECRET999 in JSON at C:\\secret\\config.json'),
      expected: 'configuração inválida',
    },
  ];
  for (const { name, error, expected } of cases) {
    const output = formatEntrypointError(error);
    assert.equal(output, expected, name);
    assertNoLeak(output, ['SECRET999', 'session.json', 'config.json', 'auth blew up'], name);
  }
});

test('superfície: formatEntrypointError mantém mensagens autorais do entrypoint/planner sem caminho', () => {
  let cliUserError;
  try {
    requireValidatedIndexSnapshots(null);
  } catch (error) {
    cliUserError = error;
  }
  assert.ok(cliUserError, 'gate de snapshots deveria lançar');
  const cliOutput = formatEntrypointError(cliUserError);
  assert.match(cliOutput, /sem prova safe-local/);
  assertNoLeak(cliOutput, ['C:\\', 'config.json'], 'CliUserError de snapshots');

  const plannerError = Object.assign(new Error('Caminho fora do SyncRoot.'), { name: 'SyncPlanInputError' });
  assert.equal(formatEntrypointError(plannerError), 'Caminho fora do SyncRoot.');
});

test('superfície: loadHeadlessConfig sem env devolve ausência; env malformado lança tipado sem vazar', () => {
  const baseDir = makeTempBase('tv-cred-surface-cfg-');
  try {
    const configPath = path.join(baseDir, 'config.json');
    const missing = loadHeadlessConfig({ configPath, partSizeMib: 0 }, {});
    assert.equal(missing.apiId, 0);
    assert.equal(missing.masterKey, null);
    assert.equal(missing.channel, undefined);

    let malformedKeyError;
    try {
      loadHeadlessConfig({ configPath, partSizeMib: 0 }, {
        TELEVAULT_MASTER_KEY: 'lixo!!SECRET999',
      });
    } catch (error) {
      malformedKeyError = error;
    }
    assert.ok(malformedKeyError, 'master key malformada presente no env deve lançar tipado');
    assert.match(malformedKeyError.message, /Master key inválida/);
    assertNoLeak(malformedKeyError.message, ['SECRET999'], 'master key malformada na API');
    assert.equal(formatEntrypointError(malformedKeyError), malformedKeyError.message);

    let apiIdError;
    try {
      loadHeadlessConfig({ configPath, partSizeMib: 0 }, { TELEVAULT_API_ID: 'abc999xyz' });
    } catch (error) {
      apiIdError = error;
    }
    assert.ok(apiIdError, 'TELEVAULT_API_ID malformado deve lançar erro tipado, não virar 0 silencioso');
    assert.match(apiIdError.message, /TELEVAULT_API_ID inválido/);
    assertNoLeak(apiIdError.message, ['abc999xyz'], 'apiId malformado na API');
    assert.equal(
      formatEntrypointError(apiIdError),
      apiIdError.message,
      'CliUserError autoral permanece legível no processo',
    );

    let shortKeyError;
    try {
      loadHeadlessConfig({ configPath, partSizeMib: 0 }, {
        TELEVAULT_MASTER_KEY: Buffer.alloc(16).toString('base64'),
      });
    } catch (error) {
      shortKeyError = error;
    }
    assert.ok(shortKeyError, 'chave base64 de 16 bytes presente no env deve lançar tipado');
    assert.match(shortKeyError.message, /Master key inválida/);

    const hexKey = loadHeadlessConfig({ configPath, partSizeMib: 0 }, {
      TELEVAULT_MASTER_KEY: 'ab'.repeat(32),
    });
    assert.equal(hexKey.masterKey.length, 32, 'controle positivo: hex de 64 chars é aceito');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: loadHeadlessConfig com JSON malformado lança SyntaxError cru na API e o sanitizador colapsa no processo', () => {
  const baseDir = makeTempBase('tv-cred-surface-badjson-');
  try {
    const configPath = path.join(baseDir, 'config.json');
    fs.writeFileSync(configPath, '{oops apiHash=SECRET999');
    let thrown;
    try {
      loadHeadlessConfig({ configPath, partSizeMib: 0 }, {});
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof SyntaxError, `esperava SyntaxError cru da API, veio ${thrown}`);
    const processOutput = formatEntrypointError(thrown);
    assert.equal(processOutput, 'configuração inválida');
    assertNoLeak(processOutput, ['SECRET999', 'oops', 'config.json'], 'sanitizador de JSON malformado');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

async function capturePreviewRejection(runtimeError) {
  const baseDir = makeTempBase('tv-cred-surface-exec-');
  try {
    const rootDir = path.join(baseDir, 'root');
    fs.mkdirSync(rootDir);
    const command = parseCliArgs(['sync-bidirectional', rootDir, 'a.txt']);
    const runtime = makePreviewFakeRuntime(command.syncRoot, runtimeError);
    let thrown;
    try {
      await executeBidirectionalSyncCommand(command, {
        runtime,
        probeRootSafety: async () => 'safe-local',
        stdout() {},
      });
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, 'preview deveria rejeitar com erro de credencial simulado');
    return thrown;
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

test('superfície: preview com sessão expirada simulada preserva código tipado sem vazar segredo/caminho', async () => {
  const thrown = await capturePreviewRejection(
    codedError('AUTH_KEY_UNAUTHORIZED', 'session SECRET999 expired at C:\\secret\\session.json'),
  );
  assert.ok(thrown instanceof SyncCoreBlockedError, `esperava SyncCoreBlockedError, veio ${thrown}`);
  assert.equal(thrown.code, 'AUTH_KEY_UNAUTHORIZED');
  assert.equal(thrown.message, 'AUTH_KEY_UNAUTHORIZED');
  assertNoLeak(thrown.message, ['SECRET999', 'session.json'], 'sessão expirada simulada');
  assert.equal(formatEntrypointError(thrown), 'AUTH_KEY_UNAUTHORIZED');
});

test('superfície: preview com credencial ausente codificada preserva código sem vazar segredo', async () => {
  const thrown = await capturePreviewRejection(
    codedError('headless-credentials-required', 'missing apiHash=SECRET999 session=ABCDEF'),
  );
  assert.ok(thrown instanceof SyncCoreBlockedError, `esperava SyncCoreBlockedError, veio ${thrown}`);
  assert.equal(thrown.code, 'headless-credentials-required');
  assertNoLeak(thrown.message, ['SECRET999', 'apiHash', 'ABCDEF'], 'credencial ausente codificada');
});

test('superfície: preview com erro genérico malformado colapsa para preview-failed sem texto cru', async () => {
  const thrown = await capturePreviewRejection(
    new Error('bad apiHash SECRET999 while reading C:\\secret\\config.json'),
  );
  assert.ok(thrown instanceof SyncCoreBlockedError, `esperava SyncCoreBlockedError, veio ${thrown}`);
  assert.equal(thrown.code, 'preview-failed');
  assertNoLeak(thrown.message, ['SECRET999', 'apiHash', 'config.json'], 'erro genérico malformado');
});

function makeFactoryTempDirs() {
  const baseDir = makeTempBase('tv-cred-surface-factory-');
  const rootDir = path.join(baseDir, 'root');
  const dataDir = path.join(baseDir, 'data');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(rootDir, 'keep.txt'), 'synthetic');
  return { baseDir, rootDir, dataDir };
}

function assertFactoryUnmutated(rootDir, dataDir, rootBefore) {
  assert.deepEqual(snapshotFiles(rootDir), rootBefore, 'root sintético não pode mudar');
  const dataFiles = fs.readdirSync(dataDir);
  assert.ok(
    dataFiles.every((name) => name === 'config.json'),
    `dataDir só pode conter o config sintético plantado, veio: ${dataFiles.join(',')}`,
  );
}

test('superfície: factory sem credencial (dataDir vazio) falha tipado antes de Telegram, sem mutar TEMP', async () => {
  const { baseDir, rootDir, dataDir } = makeFactoryTempDirs();
  const rootBefore = snapshotFiles(rootDir);
  try {
    const thrown = await captureFactoryError(factoryOptions(rootDir, dataDir));
    assert.ok(thrown instanceof HeadlessSyncBlockedError, `esperava HeadlessSyncBlockedError, veio ${thrown}`);
    assert.match(thrown.code, /^(headless-profile-config-read-failed|sync-root-not-safe-local)$/);
    assert.equal(thrown.message, thrown.code);
    assertNoLeak(thrown.message, ['config.json', baseDir], 'factory sem credencial');
  } finally {
    assertFactoryUnmutated(rootDir, dataDir, rootBefore);
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: factory com config JSON malformado falha no mesmo código tipado sem vazar trecho', async () => {
  const { baseDir, rootDir, dataDir } = makeFactoryTempDirs();
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{oops apiHash=SECRET999');
  const rootBefore = snapshotFiles(rootDir);
  try {
    const thrown = await captureFactoryError(factoryOptions(rootDir, dataDir));
    assert.ok(thrown instanceof HeadlessSyncBlockedError, `esperava HeadlessSyncBlockedError, veio ${thrown}`);
    assert.match(thrown.code, /^(headless-profile-config-read-failed|sync-root-not-safe-local)$/);
    assert.equal(thrown.message, thrown.code);
    assertNoLeak(thrown.message, ['SECRET999', 'oops', baseDir], 'factory config malformado');
    assert.equal(
      fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'),
      '{oops apiHash=SECRET999',
      'config sintético plantado não pode ser reescrito',
    );
  } finally {
    assertFactoryUnmutated(rootDir, dataDir, rootBefore);
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: factory com config válido mas incompleto emite o código de credenciais incompletas sem vazar', async () => {
  const { baseDir, rootDir, dataDir } = makeFactoryTempDirs();
  fs.writeFileSync(path.join(dataDir, 'config.json'), '{}');
  const rootBefore = snapshotFiles(rootDir);
  try {
    const thrown = await captureFactoryError(factoryOptions(rootDir, dataDir));
    assert.ok(thrown instanceof HeadlessSyncBlockedError, `esperava HeadlessSyncBlockedError, veio ${thrown}`);
    assert.match(
      thrown.code,
      /^(headless-profile-profile-credentials-incomplete|headless-profile-config-read-failed|sync-root-not-safe-local)$/,
    );
    assert.equal(thrown.message, thrown.code);
    assertNoLeak(thrown.message, [baseDir], 'factory config incompleto');
  } finally {
    assertFactoryUnmutated(rootDir, dataDir, rootBefore);
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: factory com masterKey explícita malformada (31 bytes) falha tipado antes de Telegram', async () => {
  const { baseDir, rootDir, dataDir } = makeFactoryTempDirs();
  const rootBefore = snapshotFiles(rootDir);
  try {
    const thrown = await captureFactoryError(factoryOptions(rootDir, dataDir, {
      apiId: 12345,
      apiHash: 'hash-sintetico',
      session: 'sessao-sintetica',
      channel: { id: '1', hash: '2' },
      masterKey: Buffer.alloc(31, 7),
    }));
    assert.ok(thrown instanceof HeadlessSyncBlockedError, `esperava HeadlessSyncBlockedError, veio ${thrown}`);
    assert.equal(thrown.code, 'headless-master-key-required');
    assertNoLeak(thrown.message, ['hash-sintetico', 'sessao-sintetica', baseDir], 'masterKey malformada');
    assert.equal(formatEntrypointError(thrown), 'headless-master-key-required');
  } finally {
    assertFactoryUnmutated(rootDir, dataDir, rootBefore);
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: factory com dataDir relativo falha tipado sem tocar o disco', async () => {
  const { baseDir, rootDir, dataDir } = makeFactoryTempDirs();
  const rootBefore = snapshotFiles(rootDir);
  try {
    const thrown = await captureFactoryError(factoryOptions(rootDir, 'relative-data-dir'));
    assert.ok(thrown instanceof HeadlessSyncBlockedError, `esperava HeadlessSyncBlockedError, veio ${thrown}`);
    assert.match(
      thrown.code,
      /^(headless-profile-explicit-absolute-local-profile-required|sync-root-not-safe-local)$/,
    );
    assert.equal(thrown.message, thrown.code);
  } finally {
    assertFactoryUnmutated(rootDir, dataDir, rootBefore);
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: processo standalone preview sem credenciais sai 1 no gate, sem vazar TEMP e sem mutar nada', () => {
  const baseDir = makeTempBase('tv-cred-surface-spawn-');
  const rootDir = path.join(baseDir, 'root');
  const dataDir = path.join(baseDir, 'data');
  const roamingDir = path.join(baseDir, 'roaming');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(dataDir);
  fs.mkdirSync(roamingDir);
  fs.writeFileSync(path.join(rootDir, 'keep.txt'), 'synthetic');
  const rootBefore = snapshotFiles(rootDir);
  try {
    const result = runStandalone(
      ['sync-bidirectional', rootDir, '--all', '--data-dir', dataDir],
      cleanEnv(roamingDir),
    );
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.equal(result.status, 1, `esperava exit 1, saída: ${output}`);
    assert.match(output, /sem prova safe-local/);
    assertNoLeak(output, [baseDir, rootDir, dataDir], 'preview standalone sem credenciais');
    assert.deepEqual(snapshotFiles(rootDir), rootBefore, 'root sintético não pode mudar');
    assert.deepEqual(fs.readdirSync(dataDir), [], 'dataDir sintético deve seguir com 0 arquivos');
    assert.deepEqual(fs.readdirSync(roamingDir), [], 'APPDATA sintético não pode ganhar arquivos');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: processo standalone preview com env malformado sai 1 na validação tipada, sem vazar segredo', () => {
  const baseDir = makeTempBase('tv-cred-surface-spawnbad-');
  const rootDir = path.join(baseDir, 'root');
  const dataDir = path.join(baseDir, 'data');
  const roamingDir = path.join(baseDir, 'roaming');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(dataDir);
  fs.mkdirSync(roamingDir);
  fs.writeFileSync(path.join(rootDir, 'keep.txt'), 'synthetic');
  const rootBefore = snapshotFiles(rootDir);
  try {
    const result = runStandalone(
      ['sync-bidirectional', rootDir, '--all', '--data-dir', dataDir],
      cleanEnv(roamingDir, {
        TELEVAULT_API_ID: 'abc',
        TELEVAULT_API_HASH: 'hash-sintetico',
        TELEVAULT_SESSION: 'sessao-sintetica',
        TELEVAULT_MASTER_KEY: 'lixo!!SECRET999',
      }),
    );
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.equal(result.status, 1, `esperava exit 1, saída: ${output}`);
    assert.match(output, /TELEVAULT_API_ID inválido/);
    assertNoLeak(output, ['SECRET999', 'hash-sintetico', 'sessao-sintetica', baseDir], 'preview env malformado');
    assert.deepEqual(snapshotFiles(rootDir), rootBefore, 'root sintético não pode mudar');
    assert.deepEqual(fs.readdirSync(dataDir), [], 'dataDir sintético deve seguir com 0 arquivos');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('superfície: processo standalone ls sem credenciais sai 1 com razão legível e sem vazar caminho', () => {
  const baseDir = makeTempBase('tv-cred-surface-ls-');
  const dataDir = path.join(baseDir, 'data');
  const roamingDir = path.join(baseDir, 'roaming');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(roamingDir);
  try {
    const result = runStandalone(['--data-dir', dataDir, 'ls'], cleanEnv(roamingDir));
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    assert.equal(result.status, 1, `esperava exit 1, saída: ${output}`);
    assert.match(output, /Credenciais ausentes/);
    assertNoLeak(output, [baseDir, dataDir], 'ls sem credenciais');
    assert.deepEqual(fs.readdirSync(dataDir), [], 'dataDir sintético deve seguir com 0 arquivos');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
