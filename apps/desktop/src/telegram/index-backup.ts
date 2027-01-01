'use strict';
// Index backup upload/pin and latest-index lookup.
import fs = require('node:fs');
import path = require('node:path');
import { createHash } from 'node:crypto';
import { Api } from 'telegram';
import { deriveSendMediaRandomId } from './send-media';
import * as cryptoMod from '../crypto';
import type { IndexJson } from '../index-store';
import { TelegramStorage } from './storage';
import type { TgMessage, FindIndexResult } from './protocol';
import type { IsCancelledFn } from '../webdav/types';
import { ENC_INDEX_FILE_NAME, INDEX_FILE_NAME, CHANNEL_MARK, parseKdfTag } from './protocol';

declare module './storage' {
  interface TelegramStorage {
    _waitForConnectivity?: (isCancelled?: IsCancelledFn) => Promise<void>;
    _lastIndexBackupCoalesced?: boolean;
    _uploadAndPinIndex(filePath: string, fileName: string, caption: string, oldMsgId?: number | null, operationId?: string, deletePrevious?: boolean): Promise<number>;
    backupIndex(json: IndexJson, tmpDir: string, masterKey?: Buffer | null, oldMsgId?: number | null, options?: { deferPreviousDelete?: boolean }): Promise<number>;
    _findLatestIndexMessage(): Promise<TgMessage | null>;
    findLatestIndex(knownMsgId?: number | null, masterKey?: Buffer | null, isCancelled?: IsCancelledFn): Promise<FindIndexResult | null>;
  }
}

const LAST_UPLOADED_SOURCE_HASH = new WeakMap<TelegramStorage, Map<string, { hash: string; msgId: number }>>();

function getUploadedHashMap(storage: TelegramStorage): Map<string, { hash: string; msgId: number }> {
  let map = LAST_UPLOADED_SOURCE_HASH.get(storage);
  if (!map) {
    map = new Map();
    LAST_UPLOADED_SOURCE_HASH.set(storage, map);
  }
  return map;
}

async function hashPublicationPayload(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function isIndexMessage(message: TgMessage | null | undefined): message is TgMessage {
  if (!message) return false;
  const name = message.media?.document?.attributes?.find((attribute) => attribute.fileName)?.fileName;
  return name === ENC_INDEX_FILE_NAME || name === INDEX_FILE_NAME;
}

TelegramStorage.prototype._uploadAndPinIndex = async function (this: TelegramStorage, filePath: string, fileName: string, caption: string, oldMsgId?: number | null, operationId?: string, deletePrevious = true): Promise<number> {
  try {
    // The previous message ID stays unchanged until the caller commits the new
    // backup ID. Together with peer + payload hash it gives crash retries the
    // same publication identity without tying it to an in-memory attempt.
    const peerId = this.peer?.channelId?.toString() ?? 'unknown-peer';
    const stableOperationId = operationId ?? `index-backup:v1:${peerId}:${oldMsgId ?? 'none'}:${fileName}:${caption}:${await hashPublicationPayload(filePath)}`;
    const randomId = deriveSendMediaRandomId(stableOperationId, 0);
    const { msgId } = await this.uploadFile(
      filePath, fileName, caption, undefined, undefined, undefined, undefined, randomId, 'primary', undefined, undefined, stableOperationId, 'high',
    );
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer!, id: msgId, silent: true }));
    } catch {}
    // Invariant: at most one index message in the channel. Delete the previous
    // one only after the new index is uploaded and pinned.
    if (deletePrevious && oldMsgId && oldMsgId !== msgId) await this.deleteMessages([oldMsgId]).catch(() => {});
    if (this._publicationJournal && typeof this.completePublication === 'function') {
      await this.completePublication(stableOperationId).catch((error: unknown) => {
        this.log(`[index-backup] completePublication pendente operationId=${stableOperationId} erro=${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return msgId;
  } finally {
    await fs.promises.unlink(filePath).catch(() => {});
  }
};

TelegramStorage.prototype.backupIndex = async function (this: TelegramStorage, json: IndexJson, tmpDir: string, masterKey?: Buffer | null, oldMsgId?: number | null, options?: { deferPreviousDelete?: boolean }): Promise<number> {
  if (json?.meta?.vault && !masterKey) {
    throw new Error('Recusado backup em texto claro com cofre configurado (masterKey ausente).');
  }
  // Hash the logical index, not the encrypted bytes: AES-GCM uses a fresh IV
  // on each backup attempt, but a crash retry of the same revision must retain
  // the same SendMedia randomId until lastBackupMsgId is committed by the caller.
  const peerId = this.peer?.channelId?.toString() ?? 'unknown-peer';
  const stableJson: IndexJson = { ...json };
  delete stableJson.savedAt; // serializeIndex stamps Date.now() on every retry.
  const sourceHash = createHash('sha256').update(JSON.stringify(stableJson), 'utf8').digest('hex');
  const keyFingerprint = masterKey
    ? createHash('sha256').update(masterKey).digest('hex').slice(0, 12)
    : null;
  const modeLabel = masterKey ? 'enc' : 'plain';
  const coalesceHash = `${sourceHash}:${keyFingerprint ? `enc:${keyFingerprint}` : 'plain'}`;
  const uploadedHashes = getUploadedHashMap(this);
  const previous = uploadedHashes.get(peerId);
  if (oldMsgId && previous && previous.hash === coalesceHash && previous.msgId === oldMsgId) {
    this._lastIndexBackupCoalesced = true;
    this.log(`[index-backup] skip coalesced rev=${json.rev} msgId=${oldMsgId} hash=${sourceHash.slice(0, 12)} mode=${modeLabel}`);
    return oldMsgId;
  }
  this._lastIndexBackupCoalesced = false;
  const operationId = `index-backup:v1:${peerId}:${oldMsgId ?? 'none'}:${sourceHash}`;
  let msgId: number;
  if (masterKey) {
    const filePath = path.join(tmpDir, ENC_INDEX_FILE_NAME);
    const encrypted = await cryptoMod.encryptIndexPayloadAsync(masterKey, json);
    await fs.promises.writeFile(filePath, encrypted);
    let caption = `${CHANNEL_MARK} rev ${json.rev}`;
    if (json.meta?.vault?.salt && json.meta?.vault?.scryptParams) {
      const kdfTag = Buffer.from(JSON.stringify({ s: json.meta.vault.salt, p: json.meta.vault.scryptParams })).toString('base64url');
      caption += ` kdf:${kdfTag}`;
    }
    msgId = await this._uploadAndPinIndex(filePath, ENC_INDEX_FILE_NAME, caption, oldMsgId, operationId, options?.deferPreviousDelete !== true);
  } else {
    const filePath = path.join(tmpDir, INDEX_FILE_NAME);
    const payload = Buffer.from(JSON.stringify(json), 'utf8');
    await fs.promises.writeFile(filePath, payload);
    msgId = await this._uploadAndPinIndex(filePath, INDEX_FILE_NAME, `${CHANNEL_MARK} índice rev ${json.rev}`, oldMsgId, operationId, options?.deferPreviousDelete !== true);
  }
  uploadedHashes.set(peerId, { hash: coalesceHash, msgId });
  return msgId;
};

TelegramStorage.prototype._findLatestIndexMessage = async function (this: TelegramStorage): Promise<TgMessage | null> {
  const [encMsgs, jsonMsgs] = await this._measureRtt(() => Promise.all([
    this.client.getMessages(this.peer, { limit: 20, search: ENC_INDEX_FILE_NAME }),
    this.client.getMessages(this.peer, { limit: 20, search: INDEX_FILE_NAME }),
  ]));
  let best: TgMessage | null = null;
  for (const m of [...(encMsgs || []), ...(jsonMsgs || [])]) {
    const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
    if (name !== ENC_INDEX_FILE_NAME && name !== INDEX_FILE_NAME) continue;
    if (!best || m.id > best.id) best = m;
  }
  return best;
};

TelegramStorage.prototype.findLatestIndex = async function (this: TelegramStorage, knownMsgId?: number | null, masterKey?: Buffer | null, isCancelled?: IsCancelledFn): Promise<FindIndexResult | null> {
  let best = await this._findLatestIndexMessage();
  const knownId = Number(knownMsgId);
  if (Number.isSafeInteger(knownId) && knownId > 0 && (!best || best.id < knownId)) {
    const knownMessages = await this.client.getMessages(this.peer, { ids: [knownId] }).catch(() => []);
    const known = knownMessages.find((message) => message.id === knownId && isIndexMessage(message));
    if (known) best = known;
    else if (best) return null;
  }
  if (!best) return null;
  if (knownMsgId && best.id === knownMsgId) return { msgId: best.id, same: true };
  const kdf = parseKdfTag(best.message);
  // A truncated download has no magic and fails JSON.parse. Retry the download
  // once; if the payload is still unreadable, return null so callers degrade
  // gracefully (ambiguous / false) instead of throwing every sync cycle.
  for (let attempt = 0; attempt < 2; attempt++) {
    await this._waitForConnectivity?.(isCancelled);
    const buf = Buffer.from(await this.client.downloadMedia(best, {}));
    if (cryptoMod.isEncryptedIndexPayload(buf)) {
      if (!masterKey) return { msgId: best.id, locked: true, rawBuf: buf, kdf };
      return { msgId: best.id, data: (await cryptoMod.decryptIndexPayloadAsync(masterKey, buf)) as IndexJson, encrypted: true };
    }
    try {
      return { msgId: best.id, data: JSON.parse(buf.toString('utf8')) as IndexJson, encrypted: false };
    } catch {
      if (attempt === 1) return null;
    }
  }
  return null;
};