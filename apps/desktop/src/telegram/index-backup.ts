'use strict';
// Index backup upload/pin and latest-index lookup.
import fs = require('node:fs');
import path = require('node:path');
import { Api } from 'telegram';
import * as cryptoMod from '../crypto';
import type { IndexJson } from '../index-store';
import { TelegramStorage } from './storage';
import type { TgMessage, FindIndexResult } from './protocol';
import { ENC_INDEX_FILE_NAME, INDEX_FILE_NAME, CHANNEL_MARK, parseKdfTag } from './protocol';

declare module './storage' {
  interface TelegramStorage {
    _uploadAndPinIndex(filePath: string, fileName: string, caption: string): Promise<number>;
    backupIndex(json: IndexJson, tmpDir: string, masterKey?: Buffer | null): Promise<number>;
    _findLatestIndexMessage(): Promise<TgMessage | null>;
    findLatestIndex(knownMsgId?: number | null, masterKey?: Buffer | null): Promise<FindIndexResult | null>;
  }
}

TelegramStorage.prototype._uploadAndPinIndex = async function (this: TelegramStorage, filePath: string, fileName: string, caption: string): Promise<number> {
  try {
    const { msgId } = await this.uploadFile(filePath, fileName, caption);
    try {
      await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer!, id: msgId, silent: true }));
    } catch {}
    return msgId;
  } finally {
    try { fs.unlinkSync(filePath); } catch {}
  }
};

TelegramStorage.prototype.backupIndex = async function (this: TelegramStorage, json: IndexJson, tmpDir: string, masterKey?: Buffer | null): Promise<number> {
  if (json?.meta?.vault && !masterKey) {
    throw new Error('Recusado backup em texto claro com cofre configurado (masterKey ausente).');
  }
  if (masterKey) {
    const filePath = path.join(tmpDir, ENC_INDEX_FILE_NAME);
    fs.writeFileSync(filePath, cryptoMod.encryptIndexPayload(masterKey, json));
    let caption = `${CHANNEL_MARK} rev ${json.rev}`;
    if (json.meta?.vault?.salt && json.meta?.vault?.scryptParams) {
      const kdfTag = Buffer.from(JSON.stringify({ s: json.meta.vault.salt, p: json.meta.vault.scryptParams })).toString('base64url');
      caption += ` kdf:${kdfTag}`;
    }
    return this._uploadAndPinIndex(filePath, ENC_INDEX_FILE_NAME, caption);
  }
  const filePath = path.join(tmpDir, INDEX_FILE_NAME);
  fs.writeFileSync(filePath, JSON.stringify(json));
  return this._uploadAndPinIndex(filePath, INDEX_FILE_NAME, `${CHANNEL_MARK} índice rev ${json.rev}`);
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

TelegramStorage.prototype.findLatestIndex = async function (this: TelegramStorage, knownMsgId?: number | null, masterKey?: Buffer | null): Promise<FindIndexResult | null> {
  const best = await this._findLatestIndexMessage();
  if (!best) return null;
  if (knownMsgId && best.id === knownMsgId) return { msgId: best.id, same: true };
  const buf = Buffer.from(await this.client.downloadMedia(best, {}));
  const kdf = parseKdfTag(best.message);
  if (cryptoMod.isEncryptedIndexPayload(buf)) {
    if (!masterKey) return { msgId: best.id, locked: true, rawBuf: buf, kdf };
    return { msgId: best.id, data: cryptoMod.decryptIndexPayload(masterKey, buf), encrypted: true };
  }
  return { msgId: best.id, data: JSON.parse(buf.toString('utf8')) as IndexJson, encrypted: false };
};