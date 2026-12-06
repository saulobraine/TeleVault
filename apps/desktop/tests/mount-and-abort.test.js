'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { DriveMounter } = require('../src/mount');
const { DriveServer } = require('../src/webdav');
const { IndexStore } = require('../src/index-store');
const { TelegramStorage } = require('../src/telegram');
const { Engine } = require('../src/engine');

test('DriveMounter._tryExtendDeadline estende montagem enquanto houver atividade WebDAV recente e para se ficar ocioso', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-mount-test-'));
  const vfsMetaDir = path.join(dir, 'vfsMeta');
  const cacheSub = path.join(vfsMetaDir, '\uFF1Awebdav{abc}');
  fs.mkdirSync(cacheSub, { recursive: true });
  fs.writeFileSync(path.join(cacheSub, 'item.json'), '{"Dirty":true}');

  const logs = [];
  const mounter = new DriveMounter({ rclonePath: 'rclone', cacheDir: dir, log: (...a) => logs.push(a.join(' ')) });

  const startedAt = 1_000_000;
  // 1) Primeira extensão por cache VFS populado (30s -> 180s)
  const first = mounter._tryExtendDeadline({
    now: startedAt + 30_000,
    startedAt,
    alreadyExtended: false,
    loggedActivityExtend: false,
    vfsMetaDir,
    getLastActivity: () => startedAt + 29_000,
  });
  assert.ok(first && first.byActivity === false);
  assert.equal(first.deadline, startedAt + 180_000);

  // 2) Após 180s com atividade WebDAV recente -> estende por atividade
  const second = mounter._tryExtendDeadline({
    now: startedAt + 180_000,
    startedAt,
    alreadyExtended: true,
    loggedActivityExtend: false,
    vfsMetaDir,
    getLastActivity: () => startedAt + 175_000,
  });
  assert.ok(second && second.byActivity === true);
  assert.equal(second.deadline, startedAt + 300_000);
  assert.ok(logs.some((l) => l.includes('atividade WebDAV detectada')));

  // 3) Sem atividade recente (> 120s) -> retorna null para encerrar
  const stale = mounter._tryExtendDeadline({
    now: startedAt + 300_000,
    startedAt,
    alreadyExtended: true,
    loggedActivityExtend: true,
    vfsMetaDir,
    getLastActivity: () => startedAt + 100_000,
  });
  assert.equal(stale, null);

  // 4) Atingiu teto máximo (30 min) -> retorna null mesmo com atividade
  const capped = mounter._tryExtendDeadline({
    now: startedAt + 1_800_000,
    startedAt,
    alreadyExtended: true,
    loggedActivityExtend: true,
    vfsMetaDir,
    getLastActivity: () => startedAt + 1_799_000,
  });
  assert.equal(capped, null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('DriveServer atualiza lastRequestAt e não registra stack trace de erro 500 em ECONNABORTED', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-webdav-abort-'));
  const index = new IndexStore(path.join(dir, 'indice.json'));
  index.mkdir('/sub');
  const logs = [];
  const server = new DriveServer({
    index,
    storage: {},
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    log: (...a) => logs.push(a.join(' ')),
    getMasterKey: () => Buffer.alloc(32, 1),
  });
  const port = await server.start(0);
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // PROPFIND em subpasta atualiza lastRequestAt e não precisa recalcular stats()
  let statsCalls = 0;
  const origStats = index.stats.bind(index);
  index.stats = () => { statsCalls++; return origStats(); };

  assert.equal(server.lastRequestAt, 0);
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/sub',
      method: 'PROPFIND',
      headers: { Authorization: 'Bearer tok', Depth: '1' },
    }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
  });
  assert.ok(server.lastRequestAt > 0);
  assert.equal(statsCalls, 0, 'PROPFIND fora da raiz não deve chamar index.stats()');

  // _fail com ECONNABORTED não deve logar "Erro:"
  const fakeRes = {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    end() { this.writableEnded = true; },
    writeHead() {},
  };
  server._fail(fakeRes, Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' }));
  assert.equal(logs.filter((l) => l.includes('Erro:')).length, 0);
  assert.equal(fakeRes.writableEnded, true);
});

test('TelegramStorage.uploadFile interrompe imediatamente em isCancelled sem fallback para sendFile', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tg-cancel-'));
  const filePath = path.join(dir, 'payload.bin');
  fs.writeFileSync(filePath, Buffer.alloc(2 * 1024 * 1024, 7));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let sentParts = 0;
  let sendFileCalls = 0;
  let cancelled = false;

  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), log: () => {} });
  tg.peer = { channelId: 1 };
  tg.client = {
    getSender: async () => ({
      isConnected: () => true,
      send: async () => {
        sentParts++;
        cancelled = true;
      },
    }),
    sendFile: async () => {
      sendFileCalls++;
      return { id: 999 };
    },
  };

  await assert.rejects(
    () => tg.uploadFile(filePath, 'payload.bin', '', null, null, () => cancelled),
    (err) => err && err.code === 'ECONNABORTED',
  );
  assert.equal(sendFileCalls, 0, 'não deve fazer fallback para sendFile após cancelamento');
  assert.ok(sentParts < 4, `deveria parar antes de enviar todas as 4 partes (enviou ${sentParts})`);
});

test('Engine.mount registra "Erro ao montar:" uma única vez para chamadas concorrentes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-engine-mount-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logs = [];
  const engine = new Engine({
    dataDir: dir,
    rclonePath: 'rclone',
    config: {},
    saveConfig: () => {},
    log: (...a) => logs.push(a.join(' ')),
  });

  engine._mountImpl = async () => {
    await new Promise((r) => setTimeout(r, 30));
    throw new Error('Tempo esgotado esperando a unidade aparecer.');
  };

  const results = await Promise.allSettled([engine.mount('T'), engine.mount('T'), engine.mount('T')]);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 3);
  const mountErrLogs = logs.filter((l) => l.includes('Erro ao montar:'));
  assert.equal(mountErrLogs.length, 1, `esperava 1 log de erro, veio ${mountErrLogs.length}`);
});

test('DriveServer.setMaxUploads pausa imediatamente uploads excedentes em andamento e retoma ao liberar limite', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-pause-live-'));
  const index = new IndexStore(path.join(dir, 'indice.json'));
  const masterKey = Buffer.alloc(32, 9);

  let nextMsgId = 1;
  const startedCount = { n: 0 };
  const allThreeStarted = Promise.withResolvers();
  const phase2Gate = Promise.withResolvers();
  const resumedAfterPause = [];

  const storage = {
    async uploadFile(_localPath, name, _cap, _onProgress, _ref, _isCancelled, waitIfPaused) {
      startedCount.n++;
      if (startedCount.n === 3) allThreeStarted.resolve();
      await phase2Gate.promise;
      // Simula fronteira de parte: uploads pausados devem aguardar aqui
      if (waitIfPaused) await waitIfPaused();
      resumedAfterPause.push(name);
      return { msgId: nextMsgId++, size: 8 };
    },
    async deleteMessages() {},
  };

  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'tok',
    maxUploads: 3,
    getMasterKey: () => masterKey,
    getVaultEpoch: () => 1,
  });
  const port = await server.start(0);
  t.after(async () => {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sendPut = (filePath) => new Promise((resolve, reject) => {
    const body = Buffer.from('conteudo');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: filePath,
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Length': body.length },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });

  const p1 = sendPut('/a.bin');
  const p2 = sendPut('/b.bin');
  const p3 = sendPut('/c.bin');

  await allThreeStarted.promise;

  // Reduz o limite de 3 para 1 em tempo real
  server.setMaxUploads(1);
  const pausedTrackers = [...server.active.values()].filter((a) => a.type === 'enviando' && a.paused);
  const runningTrackers = [...server.active.values()].filter((a) => a.type === 'enviando' && !a.paused);
  assert.equal(runningTrackers.length, 1, 'apenas 1 upload deve seguir ativo');
  assert.equal(pausedTrackers.length, 2, 'os 2 uploads excedentes devem ser pausados imediatamente');

  // Libera fase 2: o primeiro termina e em seguida os pausados assumem 1 a 1
  phase2Gate.resolve();
  const codes = await Promise.all([p1, p2, p3]);
  assert.deepEqual(codes, [201, 201, 201]);
  assert.equal(resumedAfterPause.length, 3);
});

test('Engine.state().mounting fica true durante a montagem e false ao concluir', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-mounting-flag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const observedStates = [];
  const gate = Promise.withResolvers();
  const engine = new Engine({
    dataDir: dir,
    rclonePath: 'rclone',
    config: {},
    saveConfig: () => {},
    onState: (s) => observedStates.push(Boolean(s.mounting)),
  });

  engine._mountImpl = async () => {
    await gate.promise;
    return engine.state();
  };

  assert.equal(engine.state().mounting, false);
  const promise = engine.mount('T');
  assert.equal(engine.state().mounting, true);
  gate.resolve();
  await promise;
  assert.equal(engine.state().mounting, false);
  assert.ok(observedStates.includes(true), 'deve emitir estado com mounting=true ao iniciar montagem');
  assert.equal(observedStates[observedStates.length - 1], false, 'deve emitir mounting=false ao finalizar');
});

