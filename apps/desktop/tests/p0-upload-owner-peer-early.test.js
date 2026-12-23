'use strict';
// Fase 3, H3: com owner=bot, uploadViaOwner subia TODAS as partes MTProto e
// só no fim chamava resolveOwnerPeer. Correção mínima: resolver ANTES das
// partes; se a própria resolução lançar/sem peer, CHANNEL_PRIVATE sai cedo
// (mesma rota que desabilita o bot e retenta via primary em uploadFile).
// Semântica preservada (fix #154 R1): resolvePeerForBot devolver o peer
// primário como fallback é LEGÍTIMO — quem rejeita é o sendFile do bot com
// CHAT_ADMIN_REQUIRED, e o fluxo antigo resolve-depois tratava igual.
// O fallback sendFile usa workers=entry.pool.laneCount (não tuning
// .uploadLanes), alinhado às lanes reais do owner.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TelegramStorage } = require('../src/telegram');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p0h3-'));
  const file = path.join(dir, 'arquivo.bin');
  fs.writeFileSync(file, Buffer.alloc(1024, 7));
  return file;
}

function makeStorage({ botEntry, primaryEntry, tryParallelImpl }) {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'hash', session: '', log: () => {} });
  storage.peer = { channelId: '555' };
  const disabled = [];
  storage._botPool = {
    acquireEntry: async () => botEntry,
    acquirePrimaryEntry: () => primaryEntry,
    releaseEntry: () => {},
    disableBot: (id) => { disabled.push(id); },
    acquire: async () => ({ bot: primaryEntry, lane: { index: 0 } }),
    senderFor: async () => ({ send: async () => true }),
    reportSuccess: () => {},
    reportFlood: () => {},
    release: () => {},
  };
  storage._tryParallelUpload = tryParallelImpl;
  return { storage, disabled };
}

test('H3: resolve do bot lancando falha cedo (zero partes via bot) e conclui via primary', async () => {
  const file = tmpFile();
  let botPartsCalls = 0;
  let primaryUploadFileOpts = null;
  let primarySendMediaCaption = null;
  let botSendFileCalls = 0;

  const botEntry = {
    id: 'bot-1', name: 'Bot 1', token: 'token-bot', isPrimary: false,
    pool: { laneCount: 4, run: (task) => task(), notifySuccess() {} },
    client: { sendFile: async () => { botSendFileCalls++; return { id: 9 }; } },
  };
  const primaryEntry = {
    id: 'primary', name: 'Principal', token: null, isPrimary: true,
    pool: { laneCount: 2, run: async (fn) => fn(), notifySuccess() {}, notifyFlood() {} },
    client: {
      uploadFile: async (opts) => { primaryUploadFileOpts = opts; return { size: 1024 }; },
      invoke: async (request) => { if (request?.className === 'messages.SendMedia') primarySendMediaCaption = request.message; return {}; },
      getResponseMessage: async () => ({ id: 7 }),
    },
  };

  const { storage, disabled } = makeStorage({
    botEntry,
    primaryEntry,
    tryParallelImpl: async (_l, _s, _n, _p, _st, _c, _w, entry) => {
      if (!entry.isPrimary) botPartsCalls++;
      return null; // força fallback sendFile
    },
  });
  // A própria resolução levanta CHANNEL_PRIVATE (bot sem acesso ao canal):
  // deve sair ANTES de qualquer parte via bot.
  storage._botSessionManager = {
    getOrCreateSession: async () => ({}),
    resolvePeerForBot: async () => {
      throw Object.assign(new Error('CHANNEL_PRIVATE'), { errorMessage: 'CHANNEL_PRIVATE' });
    },
  };

  const result = await storage.uploadFile(file);

  assert.equal(result.msgId, 7, 'deve concluir via primary');
  assert.equal(botPartsCalls, 0, 'nenhuma parte pode subir via bot antes do resolve');
  assert.equal(botSendFileCalls, 0, 'bot nao pode receber sendFile com peer nao resolvido');
  assert.deepEqual(disabled, ['bot-1'], 'bot nao resolvido deve ser desabilitado p/ retentar via primary');
  assert.ok(primaryUploadFileOpts, 'primary deve enviar arquivo via uploadFile');
  assert.ok(primaryUploadFileOpts.file, 'uploadFile recebe o arquivo local');
  assert.equal(primarySendMediaCaption, '', 'publicação final preserva caption vazio');
});

test('H3: workers do fallback sendFile = lanes do pool do owner', async () => {
  const file = tmpFile();
  let captured = null;
  let sendMediaCaption = null;
  const primaryEntry = {
    id: 'primary', name: 'Principal', token: null, isPrimary: true,
    pool: { laneCount: 4, run: async (fn) => fn(), notifySuccess() {}, notifyFlood() {} },
    client: {
      uploadFile: async (opts) => { captured = opts; return { size: 1024 }; },
      invoke: async (request) => { if (request?.className === 'messages.SendMedia') sendMediaCaption = request.message; return {}; },
      getResponseMessage: async () => ({ id: 11 }),
    },
  };
  const { storage } = makeStorage({
    botEntry: primaryEntry, // owner = primary, sem resolve de bot no caminho
    primaryEntry,
    tryParallelImpl: async () => null,
  });
  assert.equal(storage.tuning.uploadLanes, 2, 'pre-condicao: tuning.uploadLanes=2 difere das lanes do pool (4)');

  const result = await storage.uploadFile(file);

  assert.equal(result.msgId, 11);
  assert.ok(captured, 'uploadFile do fallback deve ser chamado');
  assert.equal(captured.workers, 4, 'workers do fallback deve ser entry.pool.laneCount');
  assert.equal(sendMediaCaption, '', 'caption vazia é preservada na publicação');
});
