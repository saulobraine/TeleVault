'use strict';
/**
 * Nível 3 — Smoke test E2E ao vivo no Telegram (gated por env, seguro para CI).
 *
 * Uso (PowerShell):
 *   $env:TELEVAULT_UPLOAD_E2E = '1'
 *   $env:TELEVAULT_TEST_API_ID = '123456'
 *   $env:TELEVAULT_TEST_API_HASH = '<seu_api_hash>'
 *   $env:TELEVAULT_TEST_SESSION = '<string_session>'
 *   $env:TELEVAULT_TEST_CHANNEL_ID = '<channel_id_ou_-100...>'
 *   # Opcional (65536 | 131072 | 262144 | 524288 bytes; default 65536 = 64 KiB)
 *   $env:TELEVAULT_TEST_PART_BYTES = '65536'
 *   cd apps/desktop && node --test tests/upload-e2e-telegram-live.test.js
 *
 * Uso (bash):
 *   TELEVAULT_UPLOAD_E2E=1 \
 *   TELEVAULT_TEST_API_ID=123456 \
 *   TELEVAULT_TEST_API_HASH='<seu_api_hash>' \
 *   TELEVAULT_TEST_SESSION='<string_session>' \
 *   TELEVAULT_TEST_CHANNEL_ID='<channel_id_ou_-100...>' \
 *   TELEVAULT_TEST_PART_BYTES=65536 \
 *   node --test tests/upload-e2e-telegram-live.test.js
 *
 * Nota: neste repositório o `tsc` compila `src/telegram/*.ts` in-place para
 * `src/telegram/*.js` (não existe `dist/telegram/upload.js`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

const REQUIRED_ENV_VARS = [
  'TELEVAULT_TEST_API_ID',
  'TELEVAULT_TEST_API_HASH',
  'TELEVAULT_TEST_SESSION',
  'TELEVAULT_TEST_CHANNEL_ID',
];

const ENABLED = process.env.TELEVAULT_UPLOAD_E2E === '1';
const SKIP_REASON = ENABLED
  ? false
  : 'TELEVAULT_UPLOAD_E2E!=1 (defina TELEVAULT_UPLOAD_E2E=1, TELEVAULT_TEST_API_ID, TELEVAULT_TEST_API_HASH, TELEVAULT_TEST_SESSION, TELEVAULT_TEST_CHANNEL_ID; opcional: TELEVAULT_TEST_PART_BYTES)';

const SMALL_FILE_BYTES = 4 * 1024;
const DEFAULT_PART_BYTES = 64 * 1024;

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function readLiveConfig(validPartSizesKib) {
  const missing = REQUIRED_ENV_VARS.filter((name) => {
    const val = process.env[name];
    return typeof val !== 'string' || val.trim().length === 0;
  });
  if (missing.length > 0) {
    throw new Error(`Variáveis obrigatórias ausentes para E2E Telegram ao vivo: ${missing.join(', ')}`);
  }

  const apiId = Number(process.env.TELEVAULT_TEST_API_ID.trim());
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error('TELEVAULT_TEST_API_ID inválido: esperado inteiro positivo.');
  }

  const apiHash = process.env.TELEVAULT_TEST_API_HASH.trim();
  const session = process.env.TELEVAULT_TEST_SESSION.trim();
  const rawChannelId = process.env.TELEVAULT_TEST_CHANNEL_ID.trim();
  const normalizedChannelId = rawChannelId.replace(/^-100/, '').replace(/^-/, '');
  if (!/^\d+$/.test(normalizedChannelId)) {
    throw new Error('TELEVAULT_TEST_CHANNEL_ID inválido: esperado ID numérico do canal.');
  }

  const validPartBytes = validPartSizesKib.map((kib) => kib * 1024);
  const rawPartBytes = process.env.TELEVAULT_TEST_PART_BYTES;
  let partBytes = DEFAULT_PART_BYTES;
  if (rawPartBytes !== undefined && rawPartBytes.trim().length > 0) {
    const parsed = Number(rawPartBytes.trim());
    if (!Number.isInteger(parsed) || !validPartBytes.includes(parsed)) {
      throw new Error(
        `TELEVAULT_TEST_PART_BYTES inválido (${rawPartBytes}). Valores suportados: ${validPartBytes.join(', ')}.`,
      );
    }
    partBytes = parsed;
  }

  return {
    apiId,
    apiHash,
    session,
    channelId: normalizedChannelId,
    partBytes,
    partSizeKib: partBytes / 1024,
  };
}

async function resolveTestChannel(storage, Api, channelId) {
  for await (const dialog of storage.client.iterDialogs({ limit: 500 })) {
    const entity = dialog && dialog.entity;
    if (!(entity instanceof Api.Channel)) continue;
    if (entity.id.toString() !== channelId) continue;
    if (!entity.accessHash) {
      throw new Error(`Canal ${channelId} encontrado sem accessHash.`);
    }
    return {
      peer: new Api.InputPeerChannel({ channelId: entity.id, accessHash: entity.accessHash }),
      ref: { type: 'channel', id: entity.id.toString(), hash: entity.accessHash.toString() },
    };
  }
  throw new Error(`Canal de teste ${channelId} não encontrado nos diálogos da sessão.`);
}

async function downloadAndVerify(storage, peer, ref, extractMediaInfo, msgId, expectedBytes, expectedName) {
  assert.ok(Number.isInteger(msgId) && msgId > 0, `msgId inválido retornado pelo upload: ${msgId}`);

  const messages = await storage.client.getMessages(peer, { ids: [msgId] });
  assert.ok(Array.isArray(messages) && messages.length === 1 && messages[0], `Mensagem ${msgId} não encontrada via getMessages.`);
  const msg = messages[0];
  assert.equal(msg.id, msgId);

  const info = extractMediaInfo(msg);
  assert.ok(info, `Mensagem ${msgId} não contém mídia reconhecível.`);
  assert.equal(info.size, expectedBytes.length, `Tamanho na mídia diverge para ${expectedName}.`);

  const downloaded = await storage.client.downloadMedia(msg, {});
  assert.ok(Buffer.isBuffer(downloaded), `downloadMedia não retornou Buffer para ${expectedName}.`);
  assert.equal(downloaded.length, expectedBytes.length, `Tamanho baixado diverge para ${expectedName}.`);
  assert.equal(sha256(downloaded), sha256(expectedBytes), `Checksum SHA-256 diverge para ${expectedName}.`);

  const exists = await storage.messagesExist(ref, [msgId]);
  assert.deepEqual(exists, [true], `messagesExist não confirmou ${msgId}.`);
}

test(
  'E2E Telegram ao vivo: upload pequeno e multipart com leitura e limpeza',
  { skip: SKIP_REASON, timeout: 180_000 },
  async () => {
    const { Api } = require('telegram');
    const { TelegramStorage } = require('../src/telegram');
    const { extractMediaInfo } = require('../src/telegram/media-info');
    const { DEFAULT_TUNING, VALID_PART_SIZES_KIB } = require('../src/tuning');

    const config = readLiveConfig(VALID_PART_SIZES_KIB);
    const dir = await mkdtemp(path.join(tmpdir(), 'televault-e2e-'));
    const uploadedMsgIds = [];
    let storage = null;
    let channelRef = null;

    try {
      // Nunca logar apiHash ou session.
      storage = new TelegramStorage({
        apiId: config.apiId,
        apiHash: config.apiHash,
        session: config.session,
        log: () => {},
      });
      storage.tuning = {
        ...DEFAULT_TUNING,
        partSizeKib: config.partSizeKib,
        uploadLanes: 2,
      };

      await storage.connect();
      assert.equal(await storage.isAuthorized(), true, 'Sessão do Telegram não está autorizada.');

      const channel = await resolveTestChannel(storage, Api, config.channelId);
      storage.peer = channel.peer;
      channelRef = channel.ref;

      const stamp = Date.now();

      // 1) Arquivo pequeno (4 KB aleatório)
      const smallName = `televault-e2e-${stamp}-small.bin`;
      const smallPath = path.join(dir, smallName);
      const smallData = randomBytes(SMALL_FILE_BYTES);
      await writeFile(smallPath, smallData);

      const smallRes = await storage.uploadFile(smallPath, smallName, '', undefined, channelRef);
      uploadedMsgIds.push(smallRes.msgId);
      assert.equal(smallRes.size, smallData.length);
      await downloadAndVerify(storage, channel.peer, channelRef, extractMediaInfo, smallRes.msgId, smallData, smallName);

      // 2) Arquivo multipart (2 partes cheias + 1 parte parcial)
      const multipartBytes = config.partBytes * 2 + Math.floor(config.partBytes / 2);
      const multiName = `televault-e2e-${stamp}-multipart.bin`;
      const multiPath = path.join(dir, multiName);
      const multiData = randomBytes(multipartBytes);
      await writeFile(multiPath, multiData);

      const multiStats = {};
      const handle = await storage._uploadParts(multiPath, multiData.length, multiName, undefined, multiStats);
      assert.ok(handle instanceof Api.InputFile, 'Upload multipart < 10 MiB deve retornar Api.InputFile.');
      assert.equal(handle.parts, 3, 'Esperado exatamente 3 partes no upload multipart.');
      assert.equal(multiStats.partSize, config.partBytes);
      assert.equal(multiStats.partCount, 3);

      const sentMsg = await storage._sendMedia(channel.peer, handle, '');
      uploadedMsgIds.push(sentMsg.id);
      await downloadAndVerify(storage, channel.peer, channelRef, extractMediaInfo, sentMsg.id, multiData, multiName);
    } finally {
      if (storage && channelRef && uploadedMsgIds.length > 0) {
        try {
          await storage.deleteMessages(uploadedMsgIds, channelRef);
        } catch (cleanupErr) {
          process.stderr.write(
            `[televault-e2e] falha best-effort ao apagar mensagens [${uploadedMsgIds.join(', ')}]: ${cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr)}\n`,
          );
        }
      }
      if (storage) {
        try {
          await storage.disconnect();
        } catch {
          // Best-effort disconnect para não mascarar erro original nem deixar socket aberto.
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
