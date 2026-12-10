'use strict';
// Fase 3, H3: com owner=bot, uploadViaOwner subia TODAS as partes MTProto e
// só no fim chamava resolveOwnerPeer. Se o peer do canal não resolvesse na
// sessão do bot (resolvePeerForBot cai no fallback = peer primário), o
// sendMedia falhava depois das partes já pagas. Correção mínima: resolver
// ANTES das partes; bot com peer de canal não resolvido lança
// CHANNEL_PRIVATE cedo (mesma rota que desabilita o bot e retenta via
// primary em uploadFile). E o fallback sendFile usa workers=tuning
// .uploadLanes (2) ignorando lanesPerBot do pool do owner — passa a usar
// entry.pool.laneCount.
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

test('H3: bot com peer nao resolvido falha cedo (zero partes via bot) e conclui via primary', async () => {
  const file = tmpFile();
  let botPartsCalls = 0;
  let primarySendFileOpts = null;
  let botSendFileCalls = 0;

  const botEntry = {
    id: 'bot-1', name: 'Bot 1', token: 'token-bot', isPrimary: false,
    pool: { laneCount: 4 },
    client: { sendFile: async () => { botSendFileCalls++; return { id: 9 }; } },
  };
  const primaryEntry = {
    id: 'primary', name: 'Principal', token: null, isPrimary: true,
    pool: { laneCount: 2 },
    client: {
      sendFile: async (_peer, opts) => { primarySendFileOpts = opts; return { id: 7 }; },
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
  // Sessão do bot não resolve o peer do canal: cai no fallback (peer primário).
  storage._botSessionManager = {
    getOrCreateSession: async () => ({}),
    resolvePeerForBot: async (_session, primaryPeer) => primaryPeer,
  };

  const result = await storage.uploadFile(file);

  assert.equal(result.msgId, 7, 'deve concluir via primary');
  assert.equal(botPartsCalls, 0, 'nenhuma parte pode subir via bot antes do resolve');
  assert.equal(botSendFileCalls, 0, 'bot nao pode receber sendFile com peer nao resolvido');
  assert.deepEqual(disabled, ['bot-1'], 'bot nao resolvido deve ser desabilitado p/ retentar via primary');
  assert.ok(primarySendFileOpts, 'primary deve enviar via sendFile');
});

test('H3: workers do fallback sendFile = lanes do pool do owner', async () => {
  const file = tmpFile();
  let captured = null;
  const primaryEntry = {
    id: 'primary', name: 'Principal', token: null, isPrimary: true,
    pool: { laneCount: 4 },
    client: {
      sendFile: async (_peer, opts) => { captured = opts; return { id: 11 }; },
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
  assert.ok(captured, 'sendFile do fallback deve ser chamado');
  assert.equal(captured.workers, 4, 'workers do fallback deve ser entry.pool.laneCount');
});
