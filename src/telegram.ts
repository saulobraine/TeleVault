'use strict';
// Telegram MTProto connection via GramJS:
// user login, private channel as storage drive, and chunked upload/read.
const fs = require('fs');
const path = require('path');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { readBigIntFromBuffer, generateRandomBytes } = require('telegram/Helpers');
const { computeCheck } = require('telegram/Password');
const { PreviewCache } = require('./previas');
const brand = require('./brand');
const cryptoMod = require('./crypto');

const CHANNEL_TITLE = brand.channelTitle;
const CHANNEL_MARK = brand.channelMark;
const FOLDER_CHANNEL_MARK = brand.folderChannelMark;
const INDEX_FILE_NAME = brand.indexFileName;
const ENC_INDEX_FILE_NAME = brand.encryptedIndexFileName || 'televault-index.bin';
const CHUNK_SIZE = cryptoMod.ENC_BLOCK_SIZE; // 1 MiB per request (upload.GetFile max)
const READ_PARALLELISM = 4;
const UPLOAD_CONNECTIONS = 1; // 1 connection is faster/more stable with 512 KiB parts and avoids AUTH_KEY_DUPLICATED
const UPLOAD_WORKERS = 8;
const UPLOAD_PART_SIZE = 512 * 1024;
const UPLOAD_MAX_PARTS = 4000;
const LARGE_FILE_THRESHOLD = 10 * 1024 * 1024;
const KB = 1024;
const MSG_CACHE_TTL_MS = 30 * 60 * 1000;
const PREWARM_MAX_FILES = 300;
const PREWARM_MAX_QUEUE = 600;
const PREWARM_WORKERS = 3;

const SESSION_REVOKED_RE = /AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/;
const TRANSIENT_NET_RE = /TIMEOUT|ECONNRESET|closed|disconnect/i;
const TRANSIENT_MEDIA_RE = /TIMEOUT|ECONNRESET|closed|disconnect|FLOOD/i;
const CHANNEL_MISSING_RE = /CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/;
const PREWARM_FILE_RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
const PREWARM_TAIL_RE = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i;

const EXT_BY_MIME = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-flac': '.flac',
  'audio/flac': '.flac',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/vnd.android.package-archive': '.apk',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findSectionFileOffset(buf, sectionsOffset, sectionCount, rva, size) {
  for (let i = 0, s = sectionsOffset; i < sectionCount && s + 40 <= buf.length; i++, s += 40) {
    const va = buf.readUInt32LE(s + 12);
    const vSize = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
    if (rva >= va && rva < va + vSize) {
      return { inicio: rva - va + buf.readUInt32LE(s + 20), tam: size };
    }
  }
  return null;
}

/** Locates PE resource directory (icons) in the first chunk of an .exe/.dll. */
function findPeIconRegion(buf) {
  try {
    if (!buf || buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
    const sectionCount = buf.readUInt16LE(pe + 6);
    const optSize = buf.readUInt16LE(pe + 20);
    const opt = pe + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : 96);
    if (dirs + 24 > buf.length) return null;
    const rva = buf.readUInt32LE(dirs + 16);
    const size = buf.readUInt32LE(dirs + 20);
    if (!rva || !size) return null;
    return findSectionFileOffset(buf, opt + optSize, sectionCount, rva, size);
  } catch {
    return null;
  }
}

function selectLargestPhoto(photo) {
  let best = { type: 'x', size: 0 };
  for (const sz of photo.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) {
      continue;
    }
    const size = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && size >= best.size) best = { type: sz.type, size };
  }
  return best;
}

function formatMessageDate(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function extractPhotoInfo(msg, photo) {
  if (!photo || !photo.sizes) return null;
  const best = selectLargestPhoto(photo);
  if (!best.size) return null;
  return { name: `foto_${formatMessageDate(msg)}_${msg.id}.jpg`, size: best.size, mime: 'image/jpeg', thumb: best.type };
}

function resolveDocumentName(doc, msg, mime) {
  const findAttr = (cls) => doc.attributes.find((a) => a instanceof cls);
  const fileName = findAttr(Api.DocumentAttributeFilename)?.fileName;
  if (fileName) return fileName;
  const audio = findAttr(Api.DocumentAttributeAudio);
  if (audio && (audio.performer || audio.title)) {
    return [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_BY_MIME[mime] || '.mp3');
  }
  const video = findAttr(Api.DocumentAttributeVideo);
  const prefix = video ? 'video' : audio ? 'audio' : 'arquivo';
  return `${prefix}_${formatMessageDate(msg)}_${msg.id}${EXT_BY_MIME[mime] || ''}`;
}

function extractMediaInfo(msg) {
  const media = msg.media;
  if (!media) return null;
  if (media.photo) return extractPhotoInfo(msg, media.photo);
  const doc = media.document;
  if (!doc || !doc.attributes) return null;
  const findAttr = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (findAttr(Api.DocumentAttributeSticker) || findAttr(Api.DocumentAttributeAnimated)) return null;
  const audio = findAttr(Api.DocumentAttributeAudio);
  if (audio && audio.voice) return null;
  const video = findAttr(Api.DocumentAttributeVideo);
  if (video && video.roundMessage) return null;
  const mime = doc.mimeType || '';
  return { name: resolveDocumentName(doc, msg, mime), size: Number(doc.size), mime };
}

function partCacheScope(ref) {
  return ref ? `${ref.type}${ref.id || ''}` : 'tdc';
}

function parseKdfTag(messageText) {
  const match = /\bkdf:([A-Za-z0-9_-]+)/.exec(String(messageText || ''));
  if (!match) return null;
  try {
    const parsed = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    if (parsed && parsed.s && parsed.p) return { salt: parsed.s, scryptParams: parsed.p };
  } catch {}
  return null;
}

function decryptBlockSlice(blk, buf, cryptoCtx) {
  if (buf.length < blk.encLength) {
    throw new Error(`Bloco cifrado incompleto no offset ${blk.encOffset}`);
  }
  const slice = buf.length > blk.encLength ? buf.subarray(0, blk.encLength) : buf;
  return cryptoMod.decryptBlock(cryptoCtx.fileKey, slice, {
    fileId: cryptoCtx.fileId,
    partIndex: cryptoCtx.partIndex ?? 0,
    blockIndex: blk.blockIndex,
  });
}

async function decryptBlockWithRetry(storage, part, blk, encBuf, state, cryptoCtx) {
  try {
    return decryptBlockSlice(blk, encBuf, cryptoCtx);
  } catch (err) {
    const previews = storage.previews || storage.previas;
    const cacheKey = storage._previewKey ? storage._previewKey(part, true) : null;
    const removed = previews && cacheKey && typeof previews.remove === 'function'
      ? await previews.remove(cacheKey, blk.encOffset)
      : false;
    if (!removed) throw err;
    const freshBuf = await storage._getChunk(part, blk.encOffset, state);
    const plainBuf = decryptBlockSlice(blk, freshBuf, cryptoCtx);
    if (storage._isCacheableChunk && storage._isCacheableChunk(part, blk.encOffset, true)) {
      previews.write(cacheKey, blk.encOffset, freshBuf).catch(() => {});
    }
    return plainBuf;
  }
}

async function* readEncryptedRange(storage, part, start, end, cryptoCtx) {
  const totalPlain = typeof part === 'object' ? part.size : 0;
  const mapped = cryptoMod.mapPlainRange(start, end, totalPlain);
  if (!mapped.blocks.length) return;
  const state = {};
  const pending = [];
  let next = 0;
  let parallelism = 1;
  let readCount = 0;
  const launch = () => {
    while (pending.length < parallelism && next < mapped.blocks.length) {
      const blk = mapped.blocks[next++];
      pending.push({ blk, promise: storage._trecho(part, blk.encOffset, state, true) });
    }
  };
  launch();
  while (pending.length) {
    const { blk, promise } = pending.shift();
    const encBuf = await promise;
    if (++readCount >= 2) parallelism = READ_PARALLELISM;
    launch();
    const plainBuf = await decryptBlockWithRetry(storage, part, blk, encBuf, state, cryptoCtx);
    if (blk.sliceStart < blk.sliceEnd) yield plainBuf.subarray(blk.sliceStart, blk.sliceEnd);
  }
}

async function* readPlainRange(storage, part, start, end) {
  const first = Math.floor(start / CHUNK_SIZE) * CHUNK_SIZE;
  const offsets = [];
  for (let o = first; o <= end; o += CHUNK_SIZE) offsets.push(o);
  const state = {};
  const pending = [];
  let next = 0;
  let parallelism = 1;
  let readCount = 0;
  const launch = () => {
    while (pending.length < parallelism && next < offsets.length) {
      const o = offsets[next++];
      pending.push({ o, promise: storage._trecho(part, o, state, false) });
    }
  };
  launch();
  while (pending.length) {
    const { o, promise } = pending.shift();
    const buf = await promise;
    if (++readCount >= 2) parallelism = READ_PARALLELISM;
    launch();
    const s = Math.max(start - o, 0);
    const e = Math.min(end - o + 1, buf.length);
    if (s < e) yield buf.subarray(s, e);
    if (buf.length < CHUNK_SIZE) break;
  }
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log, cacheDir }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: brand.deviceModel,
      appVersion: brand.appVersion,
      systemVersion: 'Windows',
    });
    this.client.setLogLevel('error');
    this.peer = null;
    this._msgCache = new Map();
    this._login = null;
    this.previews = cacheDir ? new PreviewCache(cacheDir) : null;
    this.previas = this.previews;
    this._prewarmQueue = [];
    this._queuedPreviewKeys = new Set();
    this._prewarmActive = 0;
    this._peRegions = new Map();
    this.lastPingMs = null;
    this._uploadPool = null;
  }

  getDcId() {
    return this.client?.session?.dcId || null;
  }

  async _measureRtt(fn) {
    const t0 = Date.now();
    const res = await fn();
    const dt = Date.now() - t0;
    if (Number.isFinite(dt) && dt >= 0) this.lastPingMs = Math.max(1, Math.round(dt));
    return res;
  }

  sessionString() {
    return this.client.session.save();
  }

  async connect() {
    await this._measureRtt(() => this.client.connect());
  }

  async isSessionValid() {
    try {
      await this._measureRtt(() => this.client.invoke(new Api.updates.GetState()));
      return true;
    } catch (e) {
      if (SESSION_REVOKED_RE.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized() {
    try {
      return await this.client.checkAuthorization();
    } catch {
      return false;
    }
  }

  async me() {
    const u = await this._measureRtt(() => this.client.getMe());
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' '),
      username: u.username || '',
      phone: u.phone || '',
    };
  }

  async sendCode(phone) {
    const res = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: res.phoneCodeHash };
    return { viaApp: res.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Peça o código primeiro');
    try {
      const res = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone,
        phoneCodeHash: this._login.hash,
        phoneCode: String(code).trim(),
      }));
      if (res instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error('Esse número não tem conta no Telegram. Crie a conta no app do Telegram primeiro.');
      }
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async _exportLoginToken() {
    try {
      return await this.client.invoke(new Api.auth.ExportLoginToken({
        apiId: this.apiId,
        apiHash: this.apiHash,
        exceptIds: [],
      }));
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async _resolveLoginToken(res) {
    if (res && res.needPassword) return { done: true, needPassword: true };
    if (res instanceof Api.auth.LoginTokenMigrateTo) {
      await this.client._switchDC(res.dcId);
      res = await this.client.invoke(new Api.auth.ImportLoginToken({ token: res.token }));
    }
    if (res instanceof Api.auth.LoginTokenSuccess) return { done: true, needPassword: false };
    return { done: false, token: res };
  }

  async _waitForQrScan(tok, cancel, state) {
    const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
    state.onQr(url, tok.expires * 1000);
    const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
    await new Promise((resolve) => {
      state.wake = resolve;
      cancel.wake = resolve;
      setTimeout(resolve, ms);
    });
    state.wake = null;
  }

  async qrLogin(onQr, cancel) {
    const state = { scanned: false, wake: null, onQr };
    const handler = (u) => {
      if (!(u instanceof Api.UpdateLoginToken)) return;
      state.scanned = true;
      if (state.wake) state.wake();
    };
    this.client.addEventHandler(handler);
    try {
      return await this._runQrLoginLoop(cancel, state);
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async _runQrLoginLoop(cancel, state) {
    while (!cancel.cancelled) {
      const initial = await this._resolveLoginToken(await this._exportLoginToken());
      if (initial.done) return { needPassword: !!initial.needPassword };
      await this._waitForQrScan(initial.token, cancel, state);
      if (!state.scanned) continue;
      state.scanned = false;
      const confirmed = await this._resolveLoginToken(await this._exportLoginToken());
      if (confirmed.done) return { needPassword: !!confirmed.needPassword };
    }
    throw Object.assign(new Error('Login por QR cancelado'), { cancelled: true });
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try {
      await this.client.invoke(new Api.auth.LogOut());
    } catch {}
  }

  async _trySavedChannel(saved) {
    if (!saved || !saved.id || !saved.hash) return null;
    this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
    try {
      const input = new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      await this.client.invoke(new Api.channels.GetChannels({ id: [input] }));
      return { ...saved, created: false };
    } catch (e) {
      this.log('Canal salvo inválido, procurando...', e.message);
      this.peer = null;
      return null;
    }
  }

  async _matchesDriveChannel(ent) {
    if (!(ent instanceof Api.Channel) || !ent.creator || ent.title !== CHANNEL_TITLE) return false;
    try {
      const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
      return (full.fullChat.about || '').includes(CHANNEL_MARK);
    } catch {
      return false;
    }
  }

  async _findExistingDriveChannel() {
    for await (const dialog of this.client.iterDialogs({ limit: 500 })) {
      const ent = dialog.entity;
      if (!(await this._matchesDriveChannel(ent))) continue;
      this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
      return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
    }
    return null;
  }

  async _createDriveChannel() {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `${brand.channelAbout} ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  async ensureChannel(saved) {
    const restored = await this._trySavedChannel(saved);
    if (restored) return restored;
    const found = await this._findExistingDriveChannel();
    if (found) return found;
    return this._createDriveChannel();
  }

  _uploadSenders() {
    if (this._uploadPool) return this._uploadPool;
    const providers = [() => this.client.getSender()];
    const dcId = this.getDcId();
    if (UPLOAD_CONNECTIONS > 1 && dcId) providers.push(() => this.client.getSender(dcId));
    this._uploadPool = providers.slice(0, UPLOAD_CONNECTIONS);
    return this._uploadPool;
  }

  async _readFileSlice(fh, localPath, begin, len) {
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const { bytesRead } = await fh.read(buf, offset, len - offset, begin + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== len) throw new Error(`Leitura curta de ${localPath} no offset ${begin}: ${offset}/${len}`);
    return buf;
  }

  async _sendPartWithRetry(getSender, partReq, state) {
    let retries = 0;
    for (;;) {
      let sender;
      try {
        sender = await getSender();
        await sender.send(partReq);
        return;
      } catch (e) {
        if (e.seconds || e.code === 420) {
          const ms = Math.max(1, e.seconds || 5) * 1000;
          state.floods++;
          state.floodMs += ms;
          await sleep(ms);
          continue;
        }
        const transient = !sender || !sender.isConnected() || TRANSIENT_NET_RE.test(e.errorMessage || '');
        if (transient && ++retries < 8) {
          state.retries++;
          await sleep(500);
          continue;
        }
        throw e;
      }
    }
  }

  async _runUploadWorker(ctx, getSender) {
    while (!ctx.state.error) {
      const partIdx = ctx.state.next++;
      if (partIdx >= ctx.partCount) return;
      try {
        const begin = partIdx * ctx.partSize;
        const len = Math.min(ctx.partSize, ctx.size - begin);
        const bytes = await this._readFileSlice(ctx.fh, ctx.localPath, begin, len);
        const req = ctx.isLarge
          ? new Api.upload.SaveBigFilePart({ fileId: ctx.fileId, filePart: partIdx, fileTotalParts: ctx.partCount, bytes })
          : new Api.upload.SaveFilePart({ fileId: ctx.fileId, filePart: partIdx, bytes });
        await this._sendPartWithRetry(getSender, req, ctx.state);
        ctx.state.uploaded += bytes.length;
        if (ctx.onProgress) ctx.onProgress(Math.min(1, ctx.state.uploaded / ctx.size));
      } catch (e) {
        ctx.state.error = e;
      }
    }
  }

  async _uploadParts(localPath, size, name, onProgress, stats) {
    const t0 = Date.now();
    const providers = this._uploadSenders();
    const isLarge = size > LARGE_FILE_THRESHOLD;
    let partSize = UPLOAD_PART_SIZE;
    if (Math.ceil(size / partSize) > UPLOAD_MAX_PARTS) partSize = Math.ceil(size / UPLOAD_MAX_PARTS / KB) * KB;
    const partCount = Math.max(1, Math.ceil(size / partSize));
    const fileId = readBigIntFromBuffer(generateRandomBytes(8), true, true);
    const fh = await fs.promises.open(localPath, 'r');
    const state = { uploaded: 0, next: 0, error: null, floods: 0, floodMs: 0, retries: 0 };
    const ctx = { fh, localPath, size, partSize, partCount, fileId, isLarge, state, onProgress };
    try {
      const workers = Math.min(partCount, UPLOAD_WORKERS);
      await Promise.allSettled(Array.from({ length: workers }, (_, i) => this._runUploadWorker(ctx, providers[i % providers.length])));
    } finally {
      await fh.close().catch(() => {});
    }
    if (state.error) throw state.error;
    if (stats) {
      Object.assign(stats, {
        partSize,
        partCount,
        floods: state.floods,
        floodMs: state.floodMs,
        reenvios: state.retries,
        partesMs: Date.now() - t0,
      });
    }
    return isLarge
      ? new Api.InputFileBig({ id: fileId, parts: partCount, name })
      : new Api.InputFile({ id: fileId, parts: partCount, name, md5Checksum: '' });
  }

  async _sendMedia(peer, handle, caption) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.sendFile(peer, { file: handle, caption, forceDocument: true });
      } catch (e) {
        const msg = e.errorMessage || '';
        const isFlood = e.seconds || e.code === 420;
        const isTransient = isFlood || TRANSIENT_MEDIA_RE.test(msg);
        if (!isTransient || attempt >= 5) throw e;
        const waitMs = isFlood ? Math.max(1, e.seconds || 5) * 1000 : 1000 * (attempt + 1);
        this.log(`Envio da mídia falhou (tentativa ${attempt + 1}), repetindo em ${Math.round(waitMs / 1000)}s:`, msg || e.message);
        await sleep(waitMs);
      }
    }
  }

  async _tryParallelUpload(localPath, size, name, onProgress, stats) {
    try {
      return await this._uploadParts(localPath, size, name, onProgress, stats);
    } catch (e) {
      this.log('Upload paralelo falhou, usando conexão única:', e.message || e);
      return null;
    }
  }

  async uploadFile(localPath, displayName, caption, onProgress, ref) {
    const size = fs.statSync(localPath).size;
    const name = displayName || path.basename(localPath);
    const cap = (caption || '').slice(0, 1000);
    const peer = ref ? this._peerFor(ref) : this.peer;
    const stats = {};
    const t0 = Date.now();
    const handle = await this._tryParallelUpload(localPath, size, name, onProgress, stats);
    const tMedia = Date.now();
    const msg = handle
      ? await this._sendMedia(peer, handle, cap)
      : await this.client.sendFile(peer, {
          file: new CustomFile(name, size, localPath),
          caption: cap,
          forceDocument: true,
          workers: UPLOAD_WORKERS,
          progressCallback: onProgress ? (p) => onProgress(Number(p)) : undefined,
        });
    const mediaMs = Date.now() - tMedia;
    const totalMs = Date.now() - t0;
    const mb = size / 1048576;
    const rate = totalMs > 0 ? mb / (totalMs / 1000) : 0;
    this.log(`Upload ${name}: ${mb.toFixed(1)} MB em ${(totalMs / 1000).toFixed(1)}s (${rate.toFixed(2)} MB/s) — partes ${stats.partCount || '?'}x${(stats.partSize || 0) / KB}KiB em ${((stats.partesMs || 0) / 1000).toFixed(1)}s, mídia ${(mediaMs / 1000).toFixed(1)}s, flood ${stats.floods || 0}x${((stats.floodMs || 0) / 1000).toFixed(1)}s, reenvios ${stats.reenvios || 0}`);
    this._msgCache.set(`${partCacheScope(ref)}:${msg.id}`, { msg, at: Date.now() });
    return { msgId: msg.id, size };
  }

  async deleteMessages(ids, ref) {
    const uniqueIds = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (ref && ref.type !== 'channel') return;
    const channel = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    const prefix = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < uniqueIds.length; i += 100) {
      const slice = uniqueIds.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel, id: slice }));
      slice.forEach((id) => this._msgCache.delete(`${prefix}:${id}`));
    }
  }

  async createChannel(title) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(title).slice(0, 128),
      about: `${brand.folderChannelAbout} ${FOLDER_CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  async renameChannel(ref, title) {
    await this.client.invoke(new Api.channels.EditTitle({
      channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }),
      title: String(title).slice(0, 128),
    }));
  }

  async forwardMessages(fromRef, ids, toRef) {
    const res = await this.client.forwardMessages(this._peerFor(toRef), {
      messages: ids,
      fromPeer: fromRef ? this._peerFor(fromRef) : this.peer,
      dropAuthor: true,
      silent: true,
    });
    return ids.map((_, i) => (res[i] && res[i].id) || null);
  }

  async messagesExist(ref, ids) {
    const msgs = await this.client.getMessages(this._peerFor(ref), { ids });
    return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
  }

  async channelExists(ref) {
    try {
      const input = new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
      const res = await this.client.invoke(new Api.channels.GetChannels({ id: [input] }));
      const ch = res.chats && res.chats[0];
      return !!ch && !(ch instanceof Api.ChannelForbidden) && !ch.left;
    } catch (e) {
      return !CHANNEL_MISSING_RE.test(e.errorMessage || '');
    }
  }

  async listOwnChannels() {
    const mainId = this.peer?.channelId ? this.peer.channelId.toString() : null;
    const list = [];
    for await (const dialog of this.client.iterDialogs({ limit: 2000 })) {
      const e = dialog.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === mainId) continue;
      list.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Canal' });
    }
    return list;
  }

  async *scanChannel(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerFor(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: extractMediaInfo(msg) };
    }
  }

  _peerFor(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Conversa desconhecida');
  }

  async _getMessage(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const cacheKey = `${partCacheScope(ref)}:${msgId}`;
    const cached = this._msgCache.get(cacheKey);
    if (!fresh && cached && Date.now() - cached.at < MSG_CACHE_TTL_MS) return cached.msg;
    const [msg] = await this.client.getMessages(this._peerFor(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Mensagem ${msgId} não encontrada (foi apagada no Telegram?)`), { code: 'ENOENT' });
    }
    this._msgCache.set(cacheKey, { msg, at: Date.now() });
    return msg;
  }

  _fileLocation(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return {
        dcId: doc.dcId,
        loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' }),
      };
    }
    const photo = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || selectLargestPhoto(photo).type;
    return {
      dcId: photo.dcId,
      loc: new Api.InputPhotoFileLocation({ id: photo.id, accessHash: photo.accessHash, fileReference: photo.fileReference, thumbSize: thumb }),
    };
  }

  async _handleChunkError(err, attempt, state) {
    const msg = err.errorMessage || '';
    if (err.code === 'ENOENT') throw err;
    if (msg.startsWith('FILE_REFERENCE')) { state.refRefresh = true; return; }
    if (err.newDc || msg.startsWith('FILE_MIGRATE')) { state.dcId = err.newDc; return; }
    if (err.seconds) { await sleep(Math.min(err.seconds, 30) * 1000); return; }
    if (attempt < 4) { await sleep(500 * (attempt + 1)); return; }
    throw err;
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._getMessage(part, attempt > 0 && state.refRefresh);
        const { dcId: docDc, loc } = this._fileLocation(msg, part);
        const sender = await this.client.getSender(state.dcId || docDc);
        const res = await this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK_SIZE,
          precise: false,
          cdnSupported: false,
        }), sender);
        return Buffer.from(res.bytes);
      } catch (e) {
        await this._handleChunkError(e, attempt, state);
      }
    }
    throw new Error('Falha ao baixar trecho');
  }

  _previewKey(part, isEncrypted = false) {
    const ref = typeof part === 'object' ? part.chat : null;
    const id = typeof part === 'object' ? part.msgId : part;
    const thumb = part && part.thumb ? `:${part.thumb}` : '';
    const base = `${partCacheScope(ref)}:${id}${thumb}`;
    return isEncrypted ? `${base}:enc` : base;
  }

  _isCacheableChunk(part, offset, isEncrypted = false) {
    if (!this.previews) return false;
    if (offset === 0) return true;
    const size = typeof part === 'object' ? (part.encSize || part.size) : 0;
    if (size && offset === Math.floor((size - 1) / CHUNK_SIZE) * CHUNK_SIZE) return true;
    if (isEncrypted) return false;
    const regionSet = this._peRegions.get(this._previewKey(part, false));
    return !!regionSet && regionSet.has(offset);
  }

  _recordPeRegion(part, buf0) {
    const region = findPeIconRegion(buf0);
    if (!region) return [];
    const size = typeof part === 'object' ? (part.encSize || part.size) : 0;
    const offsets = [];
    for (let o = Math.floor(region.inicio / CHUNK_SIZE) * CHUNK_SIZE; o < region.inicio + region.tam && offsets.length < 6; o += CHUNK_SIZE) {
      if (o > 0 && (!size || o < size)) offsets.push(o);
    }
    if (offsets.length) this._peRegions.set(this._previewKey(part, false), new Set(offsets));
    return offsets;
  }

  async _trecho(part, offset, state, isEncrypted = !!(part && typeof part === 'object' && part.encSize)) {
    const cacheKey = this._previewKey(part, isEncrypted);
    if (this.previews) {
      const cached = await this.previews.read(cacheKey, offset);
      if (cached) {
        if (offset === 0 && !isEncrypted) this._recordPeRegion(part, cached);
        return cached;
      }
    }
    const buf = await this._getChunk(part, offset, state);
    if (offset === 0 && this.previews && !isEncrypted) this._recordPeRegion(part, buf);
    if (this._isCacheableChunk(part, offset, isEncrypted)) {
      this.previews.write(cacheKey, offset, buf).catch(() => {});
    }
    return buf;
  }

  _collectPrewarmTargets(file) {
    if (!PREWARM_FILE_RE.test(file.path) || !file.parts || !file.parts.length) return [];
    const first = file.parts[0];
    const targets = [{ part: first, o: 0, enc: !!(first && first.encSize) }];
    const last = file.parts[file.parts.length - 1];
    const lastSize = last ? (last.encSize || last.size) : 0;
    if (PREWARM_TAIL_RE.test(file.path) && lastSize > CHUNK_SIZE) {
      targets.push({ part: last, o: Math.floor((lastSize - 1) / CHUNK_SIZE) * CHUNK_SIZE, enc: !!(last && last.encSize) });
    }
    return targets;
  }

  prewarm(files) {
    if (!this.previews) return;
    const fresh = [];
    for (const file of files.slice(0, PREWARM_MAX_FILES)) {
      for (const target of this._collectPrewarmTargets(file)) {
        const key = `${this._previewKey(target.part, target.enc)}@${target.o}`;
        if (this._queuedPreviewKeys.has(key)) continue;
        this._queuedPreviewKeys.add(key);
        fresh.push({ ...target, k: key });
      }
    }
    if (!fresh.length) return;
    this._prewarmQueue = fresh.concat(this._prewarmQueue).slice(0, PREWARM_MAX_QUEUE);
    this._warmMessageCache(fresh.map((x) => x.part)).catch(() => {}).finally(() => this._drainPrewarmQueue());
  }

  async _warmMessageCache(parts) {
    const groups = new Map();
    for (const pt of parts) {
      const ref = pt.chat || null;
      const ck = `${partCacheScope(ref)}:${pt.msgId}`;
      const cached = this._msgCache.get(ck);
      if (cached && Date.now() - cached.at < MSG_CACHE_TTL_MS) continue;
      const groupKey = JSON.stringify(ref);
      if (!groups.has(groupKey)) groups.set(groupKey, { ref, ids: [] });
      groups.get(groupKey).ids.push(pt.msgId);
    }
    for (const { ref, ids } of groups.values()) {
      await this._fetchMessageBatch(ref, ids);
    }
  }

  async _fetchMessageBatch(ref, ids) {
    const scope = partCacheScope(ref);
    for (let i = 0; i < ids.length; i += 100) {
      const msgs = await this.client.getMessages(this._peerFor(ref), { ids: ids.slice(i, i + 100) });
      for (const m of msgs) {
        if (m && m.media && (m.media.document || m.media.photo)) {
          this._msgCache.set(`${scope}:${m.id}`, { msg: m, at: Date.now() });
        }
      }
    }
  }

  async _processPrewarmItem(item) {
    const buf = await this._trecho(item.part, item.o, {}, item.enc);
    if (item.o !== 0 || item.enc) return;
    const extra = this._recordPeRegion(item.part, buf)
      .map((o) => ({ part: item.part, o, enc: false, k: `${this._previewKey(item.part, false)}@${o}` }))
      .filter((y) => !this._queuedPreviewKeys.has(y.k));
    extra.forEach((y) => this._queuedPreviewKeys.add(y.k));
    this._prewarmQueue = extra.concat(this._prewarmQueue);
  }

  _drainPrewarmQueue() {
    while (this._prewarmActive < PREWARM_WORKERS && this._prewarmQueue.length) {
      const item = this._prewarmQueue.shift();
      this._prewarmActive++;
      this._processPrewarmItem(item)
        .catch(() => {})
        .finally(() => {
          this._prewarmActive--;
          this._queuedPreviewKeys.delete(item.k);
          this._drainPrewarmQueue();
        });
    }
  }

  /** Reads plaintext bytes [start, end] (inclusive) from a part, decrypting 1 MiB blocks when cryptoCtx is given. */
  async *readRange(part, start, end, cryptoCtx) {
    if (end < start) return;
    if (cryptoCtx) {
      yield* readEncryptedRange(this, part, start, end, cryptoCtx);
      return;
    }
    if (typeof part === 'object' && part.encSize) {
      throw Object.assign(new Error('Arquivo cifrado requer chave do cofre'), { code: 'ELOCKED' });
    }
    yield* readPlainRange(this, part, start, end);
  }

  _formatDialogEntry(entity, mainChannelId) {
    if (entity instanceof Api.Channel) {
      if (entity.left || entity.id.toString() === mainChannelId) return null;
      return {
        key: 'c' + entity.id,
        title: entity.title || 'Sem nome',
        kind: entity.megagroup ? 'grupo' : 'canal',
        ref: { type: 'channel', id: entity.id.toString(), hash: entity.accessHash.toString() },
        criador: !!entity.creator,
        admin: !!entity.adminRights,
        privado: !entity.username,
      };
    }
    if (!(entity instanceof Api.Chat) || entity.deactivated || entity.left || entity.migratedTo) return null;
    return {
      key: 'g' + entity.id,
      title: entity.title || 'Sem nome',
      kind: 'grupo',
      ref: { type: 'chat', id: entity.id.toString() },
      criador: !!entity.creator,
      admin: !!entity.adminRights,
      privado: true,
    };
  }

  async listDialogs() {
    const mainChannelId = this.peer?.channelId ? this.peer.channelId.toString() : null;
    const list = [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const dialog of this.client.iterDialogs({ limit: 2000 })) {
      const entry = this._formatDialogEntry(dialog.entity, mainChannelId);
      if (entry) list.push(entry);
    }
    return list;
  }

  async *scanMedia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerFor(ref);
    const seen = new Set();
    const filters = [
      new Api.InputMessagesFilterPhotoVideo(),
      new Api.InputMessagesFilterDocument(),
      new Api.InputMessagesFilterMusic(),
    ];
    for (const filter of filters) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || seen.has(msg.id)) continue;
        seen.add(msg.id);
        yield { msg, info: extractMediaInfo(msg) };
      }
    }
  }

  async _uploadAndPinIndex(filePath, fileName, caption) {
    try {
      const { msgId } = await this.uploadFile(filePath, fileName, caption);
      try {
        await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true }));
      } catch {}
      return msgId;
    } finally {
      try { fs.unlinkSync(filePath); } catch {}
    }
  }

  async backupIndex(json, tmpDir, masterKey) {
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
  }

  async _findLatestIndexMessage() {
    const [encMsgs, jsonMsgs] = await this._measureRtt(() => Promise.all([
      this.client.getMessages(this.peer, { limit: 20, search: ENC_INDEX_FILE_NAME }),
      this.client.getMessages(this.peer, { limit: 20, search: INDEX_FILE_NAME }),
    ]));
    let best = null;
    for (const m of [...(encMsgs || []), ...(jsonMsgs || [])]) {
      const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
      if (name !== ENC_INDEX_FILE_NAME && name !== INDEX_FILE_NAME) continue;
      if (!best || m.id > best.id) best = m;
    }
    return best;
  }

  async findLatestIndex(knownMsgId, masterKey) {
    const best = await this._findLatestIndexMessage();
    if (!best) return null;
    if (knownMsgId && best.id === knownMsgId) return { msgId: best.id, igual: true };
    const buf = Buffer.from(await this.client.downloadMedia(best, {}));
    const kdf = parseKdfTag(best.message);
    if (cryptoMod.isEncryptedIndexPayload(buf)) {
      if (!masterKey) return { msgId: best.id, locked: true, rawBuf: buf, kdf };
      return { msgId: best.id, data: cryptoMod.decryptIndexPayload(masterKey, buf), encrypted: true };
    }
    return { msgId: best.id, data: JSON.parse(buf.toString('utf8')), encrypted: false };
  }

  async disconnect() {
    try {
      await this.client.disconnect();
    } catch {}
  }

  // Backward-compatible Portuguese aliases
  sessaoValida() { return this.isSessionValid(); }
  _enviarMidia(peer, handle, caption) { return this._sendMedia(peer, handle, caption); }
  criarCanal(title) { return this.createChannel(title); }
  renomearCanal(ref, title) { return this.renameChannel(ref, title); }
  encaminhar(fromRef, ids, toRef) { return this.forwardMessages(fromRef, ids, toRef); }
  mensagensExistem(ref, ids) { return this.messagesExist(ref, ids); }
  canalExiste(ref) { return this.channelExists(ref); }
  meusCanais() { return this.listOwnChannels(); }
  varrerCanal(ref, minId) { return this.scanChannel(ref, minId); }
  preaquecer(files) { return this.prewarm(files); }
  listarConversas() { return this.listDialogs(); }
  varrerMidia(ref, minId) { return this.scanMedia(ref, minId); }
}

module.exports = {
  findPeIconRegion,
  extractMediaInfo,
  regiaoIconesPE: findPeIconRegion,
  infoMidia: extractMediaInfo,
  TelegramStorage,
  CHANNEL_TITLE,
  INDEX_FILE_NAME,
  ENC_INDEX_FILE_NAME,
};
