'use strict';
// Regression: daily log rotation + retention, and conflict-copy policy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { FileLogger, dayStamp } = require(path.join(ROOT, 'src/main/file-logger.js'));
const { conflictCopyPath } = require(path.join(ROOT, 'src/cfapi/sync-state.js'));

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('FileLogger grava por dia e nomeia o arquivo com a data local', () => {
  const dir = tempDir('tv-log-');
  let now = new Date(2026, 11, 4, 10, 0, 0);
  const logger = new FileLogger({ logDir: dir, prefix: 'main', now: () => now });

  logger.log('primeira linha');
  logger.flush();
  const day1 = path.join(dir, 'main-2026-12-04.log');
  assert.ok(fs.existsSync(day1), 'arquivo do dia 4 deve existir');
  assert.match(fs.readFileSync(day1, 'utf8'), /10:00:00\.000 primeira linha/);

  // Cross midnight: a new file appears and the old one stops growing.
  now = new Date(2026, 11, 5, 0, 0, 1);
  logger.log('segunda linha');
  logger.flush();
  const day2 = path.join(dir, 'main-2026-12-05.log');
  assert.ok(fs.existsSync(day2), 'arquivo do dia 5 deve existir');
  assert.match(fs.readFileSync(day2, 'utf8'), /00:00:01\.000 segunda linha/);
  assert.doesNotMatch(fs.readFileSync(day1, 'utf8'), /segunda linha/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('FileLogger apaga arquivos além da retenção e preserva os recentes', () => {
  const dir = tempDir('tv-retention-');
  const stale = path.join(dir, 'main-2026-11-01.log');
  const fresh = path.join(dir, 'main-2026-12-03.log');
  fs.writeFileSync(stale, 'velho\n');
  fs.writeFileSync(fresh, 'novo\n');

  new FileLogger({
    logDir: dir,
    prefix: 'main',
    retentionDays: 7,
    now: () => new Date(2026, 11, 4, 12, 0, 0),
  });

  assert.equal(fs.existsSync(stale), false, 'arquivo com 33 dias deve ser apagado');
  assert.equal(fs.existsSync(fresh), true, 'arquivo do dia anterior deve permanecer');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('FileLogger não derruba o app quando o diretório é inválido', () => {
  const dir = tempDir('tv-bad-');
  const logger = new FileLogger({ logDir: path.join(dir, 'ok') });
  assert.doesNotThrow(() => logger.log('linha'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dayStamp formata data local com zero à esquerda', () => {
  assert.equal(dayStamp(new Date(2026, 0, 5, 23, 59, 59)), '2026-01-05');
});

test('conflictCopyPath gera irmão com timestamp preservando a extensão', () => {
  const at = Date.parse('2026-12-04T18:42:07.123Z');
  const copy = conflictCopyPath('/Vault/Fotos/foto.jpg', at);

  assert.match(copy, /^\/Vault\/Fotos\/foto \(conflito .+\)\.jpg$/);
  assert.ok(copy.startsWith('/Vault/Fotos/'), 'a cópia fica na mesma pasta');
  assert.ok(copy.endsWith('.jpg'), 'a extensão é preservada');
  assert.notEqual(copy, '/Vault/Fotos/foto.jpg', 'não sobrescreve o original');
});

test('conflictCopyPath lida com arquivo sem extensão', () => {
  const copy = conflictCopyPath('/Vault/LEIAME', Date.parse('2026-12-04T00:00:00Z'));
  assert.match(copy, /^\/Vault\/LEIAME \(conflito .+\)$/);
});

test('redactArgs mascara segredos em IPC e preserva campos de debug', () => {
  const { redactArgs } = require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js'));

  const out = redactArgs([{ password: 'senha123', remember: true, apiId: '42' }]);
  assert.doesNotMatch(out, /senha123/, 'a senha nunca pode aparecer no log');
  assert.match(out, /\[redacted\]/);
  assert.match(out, /"remember":true/, 'campos não secretos continuam legíveis');
  assert.match(out, /"apiId":"42"/);

  const nested = redactArgs([{ opts: { newPassword: 'troca', hint: 'dica' } }]);
  assert.doesNotMatch(nested, /troca|dica/, 'campos aninhados também são mascarados');

  const clone = {}; clone.self = clone;
  assert.doesNotThrow(() => redactArgs([clone]), 'estrutura circular não pode quebrar o log');
});

test('FileLogger poda diagnosticos arquivados alem da retencao pela mesma janela', () => {
  const dir = tempDir('tv-retention-archived-');
  const now = new Date(2026, 11, 4, 12, 0, 0);
  const old = now.getTime() - 20 * 86_400_000;
  const recent = now.getTime() - 86_400_000;
  const writeAged = (name, mtimeMs) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'arquivado\n');
    fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  };
  writeAged('startup-lock-111.log', old);
  writeAged('startup-lock-222.log', recent);
  writeAged('startup-diagnostics-333.log', old);
  writeAged('startup-diagnostics-444.log', now.getTime());
  writeAged('televault-startup-diagnostics-555.log', old);
  writeAged('outro-arquivo.log', old);
  const staleMain = path.join(dir, 'main-2026-11-01.log');
  fs.writeFileSync(staleMain, 'velho\n');
  const freshMain = path.join(dir, 'main-2026-12-04.log');
  fs.writeFileSync(freshMain, 'hoje\n');

  new FileLogger({ logDir: dir, prefix: 'main', retentionDays: 7, now: () => now });

  assert.equal(fs.existsSync(path.join(dir, 'startup-lock-111.log')), false, 'startup-lock antigo podado');
  assert.equal(fs.existsSync(path.join(dir, 'startup-lock-222.log')), true, 'startup-lock recente fica');
  assert.equal(fs.existsSync(path.join(dir, 'startup-diagnostics-333.log')), false, 'diagnostics antigo podado');
  assert.equal(fs.existsSync(path.join(dir, 'startup-diagnostics-444.log')), true, 'diagnostics do boot atual nunca podado no proprio boot');
  assert.equal(fs.existsSync(path.join(dir, 'televault-startup-diagnostics-555.log')), false, 'diagnostics arquivado com nome real podado');
  assert.equal(fs.existsSync(path.join(dir, 'outro-arquivo.log')), true, 'fora dos prefixos arquivados nao toca');
  assert.equal(fs.existsSync(staleMain), false, 'main- antigo continua podado');
  assert.equal(fs.existsSync(freshMain), true, 'main- de hoje intocado');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('redactArgs mascara botTokens e nomes com substring de segredo', () => {
  const { redactArgs } = require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js'));

  const legacy = redactArgs([{ botTokens: ['token-legado-mock'] }]);
  assert.ok(!legacy.includes('token-legado-mock'), 'botTokens legado nunca pode aparecer no log');

  const upper = redactArgs([{ SENHA: 'segredo-mock', Password: 'outro-mock' }]);
  assert.ok(!upper.includes('segredo-mock'), 'campo SENHA maiúsculo nunca pode aparecer no log');
  assert.ok(!upper.includes('outro-mock'), 'campo Password capitalizado nunca pode aparecer no log');
});

test('registerEnveloped mascara segredos posicionais de entrar/senha/vaultExportarChave/enviarCodigo no log', async () => {
  const { registerEnveloped } = require(path.join(ROOT, 'src/main/ipc/ipc-handlers.js'));
  const cases = [
    ['entrar', 'codigo-mock-999'],
    ['senha', 'senha-2fa-mock'],
    ['vaultExportarChave', 'export-pw-mock'],
    ['enviarCodigo', '+55001198765-mock'],
  ];
  for (const [channel, secret] of cases) {
    let handler = null;
    const lines = [];
    registerEnveloped({ handle: (_channel, fn) => { handler = fn; } }, channel, async () => ({ ok: true }), (line) => lines.push(line));
    await handler({}, secret);
    const joined = lines.join('\n');
    assert.ok(!joined.includes(secret), `${channel} nunca pode logar o segredo posicional`);
    assert.match(joined, /\[redacted\]/, `${channel} deve registrar a máscara`);
  }
});

test('log completo: sync/publish/perfil nomeados caem no arquivo diario (sink injetado)', async () => {
  const { SyncJobService } = require(path.join(ROOT, 'src/cfapi/sync-jobs.js'));
  const { SyncCore } = require(path.join(ROOT, 'src/cli/sync-core.js'));
  const dir = tempDir('tv-logsync-');
  const FIXED = new Date(2026, 11, 9, 13, 0, 0);
  const logger = new FileLogger({ logDir: dir, prefix: 'main', now: () => FIXED });
  const sink = (line) => logger.log(line);
  try {
    // Perfil/safe-local: probe nao-safe-local bloqueia nomeado.
    const coreBlocked = new SyncCore({
      runtime: {
        syncRootPath: dir,
        previewDryRun: async () => { throw new Error('nao deveria chegar aqui'); },
        preview: async () => { throw new Error('nao deveria chegar aqui'); },
        start: async () => { throw new Error('nao deveria chegar aqui'); },
        getStatus: () => null,
        cancel: () => null,
        close: async () => {},
      },
      probeRootSafety: async () => 'cloud-files',
      log: sink,
    });
    await assert.rejects(
      () => coreBlocked.previewDryRun({ syncRoot: dir, direction: 'local-to-cloud', scope: { kind: 'all' } }),
      (error) => error.code === 'sync-root-not-safe-local',
    );
    // Publish: finalize nomeia o status no diario.
    const coreOk = new SyncCore({
      runtime: {
        syncRootPath: dir,
        previewDryRun: async () => ({ status: 'ready', items: [] }),
        preview: async () => { throw new Error('nao usado'); },
        start: async () => { throw new Error('nao usado'); },
        getStatus: () => null,
        cancel: () => null,
        finalize: async () => ({ status: 'published', msgId: 42 }),
        close: async () => {},
      },
      probeRootSafety: async () => 'safe-local',
      log: sink,
    });
    const published = await coreOk.finalize();
    assert.equal(published.status, 'published');
    logger.flush();
    const daily = fs.readFileSync(path.join(dir, 'main-2026-12-09.log'), 'utf8');
    assert.match(daily, /\[profile\] sync-root not safe-local \(cloud-files\): blocked/, 'safe-local negado nomeado');
    assert.match(daily, /\[sync\] publish status=published/, 'publish nomeado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('log completo: linhas nomeadas de cripto/envio/publish caem no arquivo diario via sink do core', async () => {
  const crypto = require('node:crypto');
  const { IndexStore } = require(path.join(ROOT, 'src/index-store.js'));
  const { UploadCheckpointStore } = require(path.join(ROOT, 'src/webdav/upload-checkpoint.js'));
  const { executeCommand } = require(path.join(ROOT, 'scripts/televault-cli.js'));

  const dir = tempDir('tv-logcomplete-');
  const FIXED = new Date(2026, 11, 9, 12, 0, 0);
  const logger = new FileLogger({ logDir: dir, prefix: 'main', now: () => FIXED });
  const sink = (line) => logger.log(line);

  const masterKey = crypto.randomBytes(32);
  const messages = new Map();
  let nextId = 100;
  const storage = {
    peer: null,
    client: {},
    messages,
    async ensureChannel() { return { id: '1', hash: '2' }; },
    async uploadFile(localPath) {
      const msgId = ++nextId;
      messages.set(msgId, fs.readFileSync(localPath));
      return { msgId };
    },
    async *readRange(part, start, end, cryptoCtx) {
      const raw = messages.get(part.msgId);
      assert.ok(raw, 'parte enviada deve existir no fake');
      if (!cryptoCtx) { yield raw.subarray(start, end + 1); return; }
      const { decryptBlock, ENC_BLOCK_SIZE } = require(path.join(ROOT, 'src/crypto.js'));
      const blocks = [];
      let offset = 0;
      let blockIdx = 0;
      while (offset < raw.length) {
        const slice = raw.subarray(offset, Math.min(raw.length, offset + ENC_BLOCK_SIZE));
        blocks.push(decryptBlock(cryptoCtx.fileKey, slice, { fileId: cryptoCtx.fileId, partIndex: cryptoCtx.partIndex ?? 0, blockIndex: blockIdx }));
        offset += slice.length;
        blockIdx++;
      }
      yield Buffer.concat(blocks).subarray(start, end + 1);
    },
    async deleteMessages() {},
    async backupIndex() { return 999; },
  };

  const srcFile = path.join(dir, 'payload.bin');
  fs.writeFileSync(srcFile, crypto.randomBytes(1500 * 1024));
  const deps = {
    storage,
    index: new IndexStore(path.join(dir, 'indice.json')),
    checkpointStore: new UploadCheckpointStore(path.join(dir, 'checkpoints')),
    masterKey,
    tmpDir: dir,
    partSizeMib: 1,
    log: sink,
    probeLocalSafety: async () => 'safe-local',
    openLocalFile: async (filePath) => {
      const handle = await fs.promises.open(filePath, 'r');
      const stat = await handle.stat();
      return { stream: handle.createReadStream(), size: stat.size, close: () => handle.close() };
    },
  };

  try {
    await executeCommand({ command: 'upload', localPath: srcFile, remotePath: '/vps/payload.bin' }, deps);
    logger.flush();
    const daily = fs.readFileSync(path.join(dir, 'main-2026-12-09.log'), 'utf8');
    assert.match(daily, /\[crypto\] encrypt part=0 plain=\d+/, 'cripto inicio por parte');
    assert.match(daily, /\[crypto\] encrypted part=0 plain=\d+ enc=\d+ blocks=\d+/, 'cripto fim por parte');
    assert.match(daily, /\[upload\] start key=\/vps\/payload\.bin total=\d+ parts=2/, 'upload inicio');
    assert.match(daily, /\[upload\] part-start key=\/vps\/payload\.bin part=0 attempt=1/, 'parte inicio');
    assert.match(daily, /\[upload\] part-done key=\/vps\/payload\.bin part=0 msgId=\d+/, 'parte fim');
    assert.match(daily, /\[upload\] sent part=0 msgId=\d+ enc=\d+/, 'envio nomeado');
    assert.match(daily, /\[upload\] publish remote=\/vps\/payload\.bin/, 'publish');
    assert.match(daily, /\[upload\] published remote=\/vps\/payload\.bin/, 'published');
    assert.match(daily, /\[upload\] done key=\/vps\/payload\.bin parts=2 retries=0/, 'upload done');
    assert.doesNotMatch(daily, /masterKey|apiHash|session/i, 'nenhum segredo no log diario');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FileLogger preserva televault-startup-diagnostics-* alem do limite de contagem dentro da retencao', () => {
  const dir = tempDir('tv-diag-preserve-');
  const now = new Date(2026, 11, 4, 12, 0, 0);
  try {
    const writeFile = (name, ageMs) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'diag\n');
      const when = new Date(now.getTime() - ageMs);
      fs.utimesSync(file, when, when);
    };
    for (let i = 1; i <= 5; i += 1) {
      writeFile(`televault-startup-diagnostics-${i}.log`, i * 1000);
      writeFile(`startup-diagnostics-${i}.log`, i * 1000);
    }

    new FileLogger({
      logDir: dir,
      prefix: 'main',
      retentionDays: 7,
      maxDiagnosticFiles: 2,
      now: () => now,
    });

    for (let i = 1; i <= 5; i += 1) {
      assert.equal(
        fs.existsSync(path.join(dir, `televault-startup-diagnostics-${i}.log`)),
        true,
        `televault-startup-diagnostics-${i}.log deve ser preservado dentro da retencao`,
      );
    }
    const remainingCapped = fs.readdirSync(dir).filter((name) => name.startsWith('startup-diagnostics-'));
    assert.equal(remainingCapped.length, 2, 'startup-diagnostics-* continua limitado por maxDiagnosticFiles');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FileLogger _resolveInitialFile retoma parte parcial e avanca para .1/.2 quando cheia', () => {
  const dir = tempDir('tv-resolve-initial-');
  const now = new Date(2026, 11, 4, 12, 0, 0);
  const maxFileBytes = 1024;
  try {
    const base = path.join(dir, 'main-2026-12-04.log');
    const part1 = path.join(dir, 'main-2026-12-04.1.log');
    const part2 = path.join(dir, 'main-2026-12-04.2.log');

    fs.writeFileSync(base, 'a'.repeat(maxFileBytes));
    fs.writeFileSync(part1, 'b'.repeat(200));
    const resumed = new FileLogger({ logDir: dir, prefix: 'main', maxFileBytes, now: () => now });
    assert.equal(resumed.file, part1, 'deve retomar a parte existente abaixo de maxFileBytes');

    fs.writeFileSync(part1, 'b'.repeat(maxFileBytes));
    const rolled = new FileLogger({ logDir: dir, prefix: 'main', maxFileBytes, now: () => now });
    assert.equal(rolled.file, part2, 'deve avancar para .2.log quando base e .1.log estao cheios');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
