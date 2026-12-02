'use strict';
// Conexão com o Telegram (MTProto via GramJS).
// Login com a conta do usuário, canal privado como "disco", envio/leitura por partes.
const fs = require('fs');
const path = require('path');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { readBigIntFromBuffer, generateRandomBytes } = require('telegram/Helpers');
const { computeCheck } = require('telegram/Password');
const { Previas } = require('./previas');
const brand = require('./brand');
const cryptoMod = require('./crypto');

const CHANNEL_TITLE = brand.channelTitle;
const CHANNEL_MARK = brand.channelMark;
const FOLDER_CHANNEL_MARK = brand.folderChannelMark;
const INDEX_FILE_NAME = brand.indexFileName;
const ENC_INDEX_FILE_NAME = brand.encryptedIndexFileName || 'televault-index.bin';
const CHUNK = cryptoMod.ENC_BLOCK_SIZE; // 1 MiB por requisição (máximo do upload.GetFile)
const PARALLEL = 4;
const UPLOAD_CONNECTIONS = 1; // 1 conexão: medido mais rápido/estável com partes de 512 KiB (2ª conexão = overhead + risco de AUTH_KEY_DUPLICATED). Subir para 2 só com ganho medido.
const UPLOAD_WORKERS = 8; // partes em voo (mesmo pipeline do workers:8 antigo)
// Tamanho de parte do upload.saveFilePart/SaveBigFilePart (máximo aceito pelo Telegram).
// O padrão do gramjs é 128 KiB para <100 MB, gerando 4x mais round-trips; com RTT ~130 ms
// até o DC isso trava o throughput numa conexão. 512 KiB reduz as requisições 4x.
const UPLOAD_PART_SIZE = 512 * 1024;
const UPLOAD_MAX_PARTS = 4000; // limite do Telegram para fileTotalParts
const LARGE_FILE = 10 * 1024 * 1024; // limiar do Telegram: acima disso usa InputFileBig/SaveBigFilePart
const KB = 1024;

/** Onde ficam os recursos (ícones) de um .exe/.dll: lê o cabeçalho PE do 1º trecho. */
function regiaoIconesPE(buf) {
  try {
    if (!buf || buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
    const nSec = buf.readUInt16LE(pe + 6), optTam = buf.readUInt16LE(pe + 20), opt = pe + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : 96);
    if (dirs + 24 > buf.length) return null;
    const rva = buf.readUInt32LE(dirs + 16), tam = buf.readUInt32LE(dirs + 20);
    if (!rva || !tam) return null;
    for (let i = 0, s = opt + optTam; i < nSec && s + 40 <= buf.length; i++, s += 40) {
      const va = buf.readUInt32LE(s + 12), vtam = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
      if (rva >= va && rva < va + vtam) return { inicio: rva - va + buf.readUInt32LE(s + 20), tam };
    }
  } catch {}
  return null;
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
    this.peer = null; // InputPeerChannel
    this._msgCache = new Map(); // msgId -> {msg, at}
    this._login = null;
    this.previas = cacheDir ? new Previas(cacheDir) : null;
    this._filaPrev = [];
    this._naFila = new Set();
    this._trabalhando = 0;
    this._regioes = new Map(); // chave -> Set(offsets) de ícones de .exe
    this.lastPingMs = null;
    this._uploadPool = null; // provedores de sender (mesmo DC) para upload paralelo
  }

  getDcId() {
    return this.client?.session?.dcId || null;
  }

  async _measureRtt(fn) {
    const t0 = Date.now();
    const res = await fn();
    const dt = Date.now() - t0;
    if (Number.isFinite(dt) && dt >= 0) {
      this.lastPingMs = Math.max(1, Math.round(dt));
    }
    return res;
  }

  sessionString() { return this.client.session.save(); }

  async connect() { await this._measureRtt(() => this.client.connect()); }

  /** true = logado; false = sessão encerrada pelo Telegram; lança erro se for problema de rede. */
  async sessaoValida() {
    try { await this._measureRtt(() => this.client.invoke(new Api.updates.GetState())); return true; }
    catch (e) {
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized() {
    try { return await this.client.checkAuthorization(); } catch { return false; }
  }

  async me() {
    const u = await this._measureRtt(() => this.client.getMe());
    return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  }

  // ---------- Login em etapas ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Peça o código primeiro');
    try {
      const r = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone, phoneCodeHash: this._login.hash, phoneCode: String(code).trim(),
      }));
      if (r instanceof Api.auth.AuthorizationSignUpRequired) throw new Error('Esse número não tem conta no Telegram. Crie a conta no app do Telegram primeiro.');
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportar = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const tratar = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportar(); }
        catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        const t = await tratar(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
        onQr(url, tok.expires * 1000);
        const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => { wake = res; cancel.wake = res; setTimeout(res, ms); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await tratar(await exportar());
            if (t2.done) return { needPassword: false };
          } catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        }
      }
      throw Object.assign(new Error('Login por QR cancelado'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
  }

  // ---------- Canal privado ----------
  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })] }));
        return { ...saved, created: false };
      } catch (e) { this.log('Canal salvo inválido, procurando...', e.message); this.peer = null; }
    }
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && ent.title === CHANNEL_TITLE) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(CHANNEL_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title, created: false };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `${brand.channelAbout} ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  // ---------- Envio ----------
  /**
   * Provedores de sender para o upload. Hoje só o sender principal (UPLOAD_CONNECTIONS=1):
   * medido mais rápido e estável que abrir uma 2ª conexão MTProto com a mesma auth key.
   * ponytail: p/ 2 conexões, adicione `() => this.client.getSender(dcId)` — NUNCA novos
   * TelegramClient com a mesma StringSession (risco de AUTH_KEY_DUPLICATED).
   */
  _uploadSenders() {
    if (!this._uploadPool) {
      const prov = [() => this.client.getSender()];
      const dcId = this.getDcId();
      if (UPLOAD_CONNECTIONS > 1 && dcId) prov.push(() => this.client.getSender(dcId));
      this._uploadPool = prov.slice(0, UPLOAD_CONNECTIONS);
    }
    return this._uploadPool;
  }

  /** Sobe as partes distribuindo entre os senders (fila contínua). Devolve InputFile(Big); lança em falha. */
  async _uploadParts(localPath, size, name, onProgress, stats) {
    const t0 = Date.now();
    const prov = this._uploadSenders();
    const isLarge = size > LARGE_FILE;
    // Telegram aceita até 512 KiB por parte; acima disso, cresce para não passar de 4000 partes.
    let partSize = UPLOAD_PART_SIZE;
    if (Math.ceil(size / partSize) > UPLOAD_MAX_PARTS) partSize = Math.ceil(size / UPLOAD_MAX_PARTS / KB) * KB;
    const partCount = Math.max(1, Math.ceil(size / partSize));
    const fileId = readBigIntFromBuffer(generateRandomBytes(8), true, true);
    const fh = await fs.promises.open(localPath, 'r');
    let enviados = 0;
    let next = 0;
    let falha = null;
    let floods = 0;
    let floodMs = 0;
    let reenvios = 0;

    const lerParte = async (j) => {
      const begin = j * partSize;
      const len = Math.min(partSize, size - begin);
      const buf = Buffer.allocUnsafe(len);
      let off = 0;
      while (off < len) {
        const { bytesRead } = await fh.read(buf, off, len - off, begin + off);
        if (!bytesRead) break;
        off += bytesRead;
      }
      if (off !== len) throw new Error(`Leitura curta de ${localPath} no offset ${begin}: ${off}/${len}`);
      return buf;
    };

    const enviarParte = async (getSender, j, bytes) => {
      let tentativas = 0;
      for (;;) {
        let sender;
        try {
          sender = await getSender();
          await sender.send(isLarge
            ? new Api.upload.SaveBigFilePart({ fileId, filePart: j, fileTotalParts: partCount, bytes })
            : new Api.upload.SaveFilePart({ fileId, filePart: j, bytes }));
          return;
        } catch (e) {
          const m = e.errorMessage || '';
          if (e.seconds || e.code === 420) {
            // FLOOD_WAIT: honra o tempo pedido e reenvia a MESMA parte. Nunca re-sobe o arquivo.
            const ms = Math.max(1, e.seconds || 5) * 1000;
            floods++;
            floodMs += ms;
            await new Promise((r) => setTimeout(r, ms));
            continue;
          }
          if ((!sender || !sender.isConnected() || /TIMEOUT|ECONNRESET|closed|disconnect/i.test(m)) && ++tentativas < 8) {
            reenvios++;
            await new Promise((r) => setTimeout(r, 500));
            continue;
          }
          throw e;
        }
      }
    };

    const trabalhar = async (getSender) => {
      while (!falha) {
        const j = next++;
        if (j >= partCount) return;
        try {
          const bytes = await lerParte(j);
          await enviarParte(getSender, j, bytes);
          enviados += bytes.length;
          if (onProgress) onProgress(Math.min(1, enviados / size));
        } catch (e) {
          falha = e;
        }
      }
    };

    try {
      const workers = Math.min(partCount, UPLOAD_WORKERS);
      await Promise.allSettled(Array.from({ length: workers }, (_, i) => trabalhar(prov[i % prov.length])));
    } finally {
      await fh.close().catch(() => {});
    }
    if (falha) throw falha;
    if (stats) Object.assign(stats, { partSize, partCount, floods, floodMs, reenvios, partesMs: Date.now() - t0 });
    return isLarge
      ? new Api.InputFileBig({ id: fileId, parts: partCount, name })
      : new Api.InputFile({ id: fileId, parts: partCount, name, md5Checksum: '' });
  }

  /**
   * Envia a mídia já com as partes no DC. Retenta o MESMO handle em erro transitório/FLOOD
   * (nunca re-sobe o arquivo); propaga erro fatal. Isso evita mensagem duplicada e partes órfãs.
   */
  async _enviarMidia(peer, handle, cap) {
    for (let tent = 0; ; tent++) {
      try {
        return await this.client.sendFile(peer, { file: handle, caption: cap, forceDocument: true });
      } catch (e) {
        const m = e.errorMessage || '';
        const flood = e.seconds || e.code === 420;
        const transiente = flood || /TIMEOUT|ECONNRESET|closed|disconnect|FLOOD/i.test(m);
        if (!transiente || tent >= 5) throw e;
        const espera = flood ? Math.max(1, e.seconds || 5) * 1000 : 1000 * (tent + 1);
        this.log(`Envio da mídia falhou (tentativa ${tent + 1}), repetindo em ${Math.round(espera / 1000)}s:`, m || e.message);
        await new Promise((r) => setTimeout(r, espera));
      }
    }
  }

  async uploadFile(localPath, displayName, caption, onProgress, ref) {
    const size = fs.statSync(localPath).size;
    const name = displayName || path.basename(localPath);
    const cap = (caption || '').slice(0, 1000);
    const peer = ref ? this._peerDe(ref) : this.peer;

    // P2: upload paralelo próprio. O re-upload completo só acontece se o upload das PARTES
    // falhar; se as partes subiram e só o SendMedia falhou, re-tenta o MESMO handle.
    let handle = null;
    const stats = {};
    const t0 = Date.now();
    try {
      handle = await this._uploadParts(localPath, size, name, onProgress, stats);
    } catch (e) {
      this.log('Upload paralelo falhou, usando conexão única:', e.message || e);
    }
    const tMidia = Date.now();
    const msg = handle
      ? await this._enviarMidia(peer, handle, cap)
      : await this.client.sendFile(peer, {
          file: new CustomFile(name, size, localPath),
          caption: cap,
          forceDocument: true,
          workers: 8,
          progressCallback: onProgress ? (p) => onProgress(Number(p)) : undefined,
        });
    const midiaMs = Date.now() - tMidia;
    const totalMs = Date.now() - t0;
    const mb = size / 1048576;
    this.log(`Upload ${name}: ${mb.toFixed(1)} MB em ${(totalMs / 1000).toFixed(1)}s (${(mb / (totalMs / 1000)).toFixed(2)} MB/s) — partes ${stats.partCount || '?'}x${(stats.partSize || 0) / KB}KiB em ${((stats.partesMs || 0) / 1000).toFixed(1)}s, mídia ${(midiaMs / 1000).toFixed(1)}s, flood ${stats.floods || 0}x${((stats.floodMs || 0) / 1000).toFixed(1)}s, reenvios ${stats.reenvios || 0}`);
    this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
    return { msgId: msg.id, size };
  }

  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (ref && ref.type !== 'channel') return;
    const canal = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    const pre = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel: canal, id: slice }));
      slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
    }
  }

  // ---------- Pastas = canais privados ----------
  async criarCanal(titulo) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(titulo).slice(0, 128),
      about: `${brand.folderChannelAbout} ${FOLDER_CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    return { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
  }

  async renomearCanal(ref, titulo) {
    await this.client.invoke(new Api.channels.EditTitle({ channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }), title: String(titulo).slice(0, 128) }));
  }

  async encaminhar(deRef, ids, paraRef) {
    const r = await this.client.forwardMessages(this._peerDe(paraRef), { messages: ids, fromPeer: deRef ? this._peerDe(deRef) : this.peer, dropAuthor: true, silent: true });
    return ids.map((_, i) => (r[i] && r[i].id) || null);
  }

  async mensagensExistem(ref, ids) {
    const msgs = await this.client.getMessages(this._peerDe(ref), { ids });
    return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
  }

  async canalExiste(ref) {
    try {
      const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })] }));
      const c = r.chats && r.chats[0];
      return !!c && !(c instanceof Api.ChannelForbidden) && !c.left;
    } catch (e) {
      const m = e.errorMessage || '';
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/.test(m)) return false;
      return true;
    }
  }

  async meusCanais() {
    const principal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === principal) continue;
      lista.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Canal' });
    }
    return lista;
  }

  async *varrerCanal(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg) };
    }
  }

  // ---------- Leitura ----------
  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Conversa desconhecida');
  }

  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Mensagem ${msgId} não encontrada (foi apagada no Telegram?)`), { code: 'ENOENT' });
    }
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _localizacao(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return { dcId: doc.dcId, loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' }) };
    }
    const ph = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || maiorFoto(ph).type;
    return { dcId: ph.dcId, loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }) };
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._message(part, attempt > 0 && state.refRefresh);
        const { dcId: dcDoc, loc } = this._localizacao(msg, part);
        const dcId = state.dcId || dcDoc;
        const sender = await this.client.getSender(dcId);
        const r = await this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender);
        return Buffer.from(r.bytes);
      } catch (e) {
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 30) * 1000)); continue; }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error('Falha ao baixar trecho');
  }

  // ---------- Cache de carregamento (prévias) ----------
  _chavePrev(part, isEncrypted = false) {
    const ref = typeof part === 'object' ? part.chat : null;
    const id = typeof part === 'object' ? part.msgId : part;
    const base = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + id + (part && part.thumb ? ':' + part.thumb : '');
    return isEncrypted ? `${base}:enc` : base;
  }

  /** O 1º trecho de todo arquivo e o último (usando encSize quando cifrado) ficam guardados em disco. */
  _cacheavel(part, offset, isEncrypted = false) {
    if (!this.previas) return false;
    if (offset === 0) return true;
    const size = typeof part === 'object' ? (part.encSize || part.size) : 0;
    if (size && offset === Math.floor((size - 1) / CHUNK) * CHUNK) return true;
    if (!isEncrypted) {
      const r = this._regioes.get(this._chavePrev(part, false));
      return !!r && r.has(offset);
    }
    return false;
  }

  _anotarRegiao(part, buf0) {
    const r = regiaoIconesPE(buf0);
    if (!r) return [];
    const size = typeof part === 'object' ? (part.encSize || part.size) : 0;
    const offs = [];
    for (let o = Math.floor(r.inicio / CHUNK) * CHUNK; o < r.inicio + r.tam && offs.length < 6; o += CHUNK) {
      if (o > 0 && (!size || o < size)) offs.push(o);
    }
    if (offs.length) this._regioes.set(this._chavePrev(part, false), new Set(offs));
    return offs;
  }

  async _trecho(part, offset, state, isEncrypted = !!(part && typeof part === 'object' && part.encSize)) {
    const cacheKey = this._chavePrev(part, isEncrypted);
    if (this.previas) {
      const b = await this.previas.ler(cacheKey, offset);
      if (b) {
        if (offset === 0 && !isEncrypted) this._anotarRegiao(part, b);
        return b;
      }
    }
    const buf = await this._getChunk(part, offset, state);
    if (offset === 0 && this.previas && !isEncrypted) this._anotarRegiao(part, buf);
    if (this._cacheavel(part, offset, isEncrypted)) {
      this.previas.gravar(cacheKey, offset, buf).catch(() => {});
    }
    return buf;
  }

  preaquecer(arquivos) {
    if (!this.previas) return;
    const RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
    const FIM = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i;
    const novos = [];
    for (const f of arquivos.slice(0, 300)) {
      if (!RE.test(f.path) || !f.parts || !f.parts.length) continue;
      const p0 = f.parts[0];
      const pts = [{ part: p0, o: 0, enc: !!(p0 && p0.encSize) }];
      const ult = f.parts[f.parts.length - 1];
      const ultSize = ult ? (ult.encSize || ult.size) : 0;
      if (FIM.test(f.path) && ultSize > CHUNK) {
        pts.push({ part: ult, o: Math.floor((ultSize - 1) / CHUNK) * CHUNK, enc: !!(ult && ult.encSize) });
      }
      for (const x of pts) {
        const k = this._chavePrev(x.part, x.enc) + '@' + x.o;
        if (this._naFila.has(k)) continue;
        this._naFila.add(k);
        novos.push({ ...x, k });
      }
    }
    if (!novos.length) return;
    this._filaPrev = novos.concat(this._filaPrev).slice(0, 600);
    this._aquecerMensagens(novos.map((x) => x.part)).catch(() => {}).finally(() => this._rodarFila());
  }

  async _aquecerMensagens(partes) {
    const grupos = new Map();
    for (const pt of partes) {
      const ref = pt.chat || null;
      const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + pt.msgId;
      const c = this._msgCache.get(ck);
      if (c && Date.now() - c.at < 30 * 60 * 1000) continue;
      const g = JSON.stringify(ref);
      if (!grupos.has(g)) grupos.set(g, { ref, ids: [] });
      grupos.get(g).ids.push(pt.msgId);
    }
    for (const { ref, ids } of grupos.values()) {
      for (let i = 0; i < ids.length; i += 100) {
        const lote = ids.slice(i, i + 100);
        const msgs = await this.client.getMessages(this._peerDe(ref), { ids: lote });
        msgs.forEach((m) => {
          if (m && m.media && (m.media.document || m.media.photo)) this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + m.id, { msg: m, at: Date.now() });
        });
      }
    }
  }

  _rodarFila() {
    while (this._trabalhando < 3 && this._filaPrev.length) {
      const x = this._filaPrev.shift();
      this._trabalhando++;
      (async () => {
        const buf = await this._trecho(x.part, x.o, {}, x.enc);
        if (x.o === 0 && !x.enc) {
          const extra = this._anotarRegiao(x.part, buf).map((o) => ({ part: x.part, o, enc: false, k: this._chavePrev(x.part, false) + '@' + o }))
            .filter((y) => !this._naFila.has(y.k));
          extra.forEach((y) => this._naFila.add(y.k));
          this._filaPrev = extra.concat(this._filaPrev);
        }
      })().catch(() => {}).finally(() => { this._trabalhando--; this._naFila.delete(x.k); this._rodarFila(); });
    }
  }

  /** Lê bytes plaintext [start, end] (inclusivo) de uma parte. Decifra blocos 1 MiB quando cryptoCtx é fornecido. */
  async *readRange(part, start, end, cryptoCtx) {
    if (end < start) return;

    if (cryptoCtx) {
      const totalPlain = typeof part === 'object' ? part.size : 0;
      const mapped = cryptoMod.mapPlainRange(start, end, totalPlain);
      if (!mapped.blocks.length) return;
      const state = {};
      const pending = [];
      let next = 0;
      let paralelo = 1, lidos = 0;
      const launch = () => {
        while (pending.length < paralelo && next < mapped.blocks.length) {
          const blk = mapped.blocks[next++];
          pending.push({ blk, p: this._trecho(part, blk.encOffset, state, true) });
        }
      };
      launch();
      while (pending.length) {
        const { blk, p } = pending.shift();
        let encBuf = await p;
        if (++lidos >= 2) paralelo = PARALLEL;
        launch();
        const tryDecrypt = (buf) => {
          if (buf.length < blk.encLength) {
            throw new Error(`Bloco cifrado incompleto no offset ${blk.encOffset}`);
          }
          const slice = buf.length > blk.encLength ? buf.subarray(0, blk.encLength) : buf;
          return cryptoMod.decryptBlock(cryptoCtx.fileKey, slice, {
            fileId: cryptoCtx.fileId,
            partIndex: cryptoCtx.partIndex ?? 0,
            blockIndex: blk.blockIndex,
          });
        };

        let plainBuf;
        try {
          plainBuf = tryDecrypt(encBuf);
        } catch (err) {
          const cacheKey = this._chavePrev(part, true);
          const removed = this.previas && typeof this.previas.remover === 'function'
            ? await this.previas.remover(cacheKey, blk.encOffset)
            : false;
          if (!removed) throw err;
          const freshBuf = await this._getChunk(part, blk.encOffset, state);
          plainBuf = tryDecrypt(freshBuf);
          if (this._cacheavel(part, blk.encOffset, true)) {
            this.previas.gravar(cacheKey, blk.encOffset, freshBuf).catch(() => {});
          }
        }
        if (blk.sliceStart < blk.sliceEnd) {
          yield plainBuf.subarray(blk.sliceStart, blk.sliceEnd);
        }
      }
      return;
    }

    if (typeof part === 'object' && part.encSize) {
      throw Object.assign(new Error('Arquivo cifrado requer chave do cofre'), { code: 'ELOCKED' });
    }

    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0;
    let paralelo = 1, lidos = 0;
    const launch = () => { while (pending.length < paralelo && next < offsets.length) { const o = offsets[next++]; pending.push({ o, p: this._trecho(part, o, state, false) }); } };
    launch();
    while (pending.length) {
      const { o, p } = pending.shift();
      let buf = await p;
      if (++lidos >= 2) paralelo = PARALLEL;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK) break;
    }
  }

  // ---------- Sincronização: conversas e mídia ----------
  async listarConversas() {
    const meuCanal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === meuCanal) continue;
        lista.push({ key: 'c' + e.id, title: e.title || 'Sem nome', kind: e.megagroup ? 'grupo' : 'canal', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: !e.username });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        lista.push({ key: 'g' + e.id, title: e.title || 'Sem nome', kind: 'grupo', ref: { type: 'chat', id: e.id.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: true });
      }
    }
    return lista;
  }

  async *varrerMidia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerDe(ref);
    const vistos = new Set();
    const filtros = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filtros) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 1 })) {
        if (!msg || vistos.has(msg.id)) continue;
        vistos.add(msg.id);
        yield { msg, info: infoMidia(msg) };
      }
    }
  }

  // ---------- Backup do índice dentro do próprio canal ----------
  async backupIndex(json, tmpDir, masterKey) {
    if (json && json.meta && json.meta.vault && !masterKey) {
      throw new Error('Recusado backup em texto claro com cofre configurado (masterKey ausente).');
    }
    if (masterKey) {
      const p = path.join(tmpDir, ENC_INDEX_FILE_NAME);
      const payload = cryptoMod.encryptIndexPayload(masterKey, json);
      fs.writeFileSync(p, payload);
      let caption = `${CHANNEL_MARK} rev ${json.rev}`;
      if (json.meta && json.meta.vault && json.meta.vault.salt && json.meta.vault.scryptParams) {
        const kdfTag = Buffer.from(JSON.stringify({ s: json.meta.vault.salt, p: json.meta.vault.scryptParams })).toString('base64url');
        caption += ` kdf:${kdfTag}`;
      }
      try {
        const { msgId } = await this.uploadFile(p, ENC_INDEX_FILE_NAME, caption);
        try { await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true })); } catch {}
        return msgId;
      } finally {
        try { fs.unlinkSync(p); } catch {}
      }
    }

    const p = path.join(tmpDir, INDEX_FILE_NAME);
    fs.writeFileSync(p, JSON.stringify(json));
    try {
      const { msgId } = await this.uploadFile(p, INDEX_FILE_NAME, `${CHANNEL_MARK} índice rev ${json.rev}`);
      try { await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true })); } catch {}
      return msgId;
    } finally {
      try { fs.unlinkSync(p); } catch {}
    }
  }

  /** Procura o backup de índice mais recente no canal (cifrado ou legado). */
  async findLatestIndex(conhecido, masterKey) {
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
    if (!best) return null;
    if (conhecido && best.id === conhecido) return { msgId: best.id, igual: true };

    const buf = Buffer.from(await this.client.downloadMedia(best, {}));
    let kdf = null;
    const km = /\bkdf:([A-Za-z0-9_-]+)/.exec(String(best.message || ''));
    if (km) {
      try {
        const parsed = JSON.parse(Buffer.from(km[1], 'base64url').toString('utf8'));
        if (parsed && parsed.s && parsed.p) kdf = { salt: parsed.s, scryptParams: parsed.p };
      } catch {}
    }

    if (cryptoMod.isEncryptedIndexPayload(buf)) {
      if (!masterKey) return { msgId: best.id, locked: true, rawBuf: buf, kdf };
      const data = cryptoMod.decryptIndexPayload(masterKey, buf);
      return { msgId: best.id, data, encrypted: true };
    }

    const data = JSON.parse(buf.toString('utf8'));
    return { msgId: best.id, data, encrypted: false };
  }

  async disconnect() { try { await this.client.disconnect(); } catch {} }
}

function maiorFoto(ph) {
  let melhor = { type: 'x', size: 0 };
  for (const sz of ph.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
    const tam = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && tam >= melhor.size) melhor = { type: sz.type, size: tam };
  }
  return melhor;
}

const EXT_MIME = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk' };

function dataNome(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function infoMidia(msg) {
  const m = msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = maiorFoto(m.photo);
    if (!f.size) return null;
    return { name: `foto_${dataNome(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker) || at(Api.DocumentAttributeAnimated)) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (video && video.roundMessage) return null;
  const mime = doc.mimeType || '';
  let name = at(Api.DocumentAttributeFilename)?.fileName;
  if (!name && audio && (audio.performer || audio.title)) name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  if (!name) name = `${video ? 'video' : audio ? 'audio' : 'arquivo'}_${dataNome(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

module.exports = { regiaoIconesPE, infoMidia, TelegramStorage, CHANNEL_TITLE, INDEX_FILE_NAME, ENC_INDEX_FILE_NAME };
