'use strict';
// Local loopback WebDAV server (127.0.0.1) exposing the virtual index and Telegram storage.
// Streams uploads into 1 MiB AES-256-GCM encrypted blocks and serves decrypted byte ranges on demand.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, parentOf, baseOf, tagParte: tagMsg } = require('./index-store');
const brand = require('./brand');
const cryptoMod = require('./crypto');

const PART_SIZE_BLOCKS = 1800; // 1800 * 1 MiB = 1,887,436,800 encrypted bytes (< 2 GB Telegram limit)
const PART_PLAIN_MAX = PART_SIZE_BLOCKS * cryptoMod.PLAIN_BLOCK_SIZE;
const FAKE_TOTAL_BYTES = 1024 ** 5; // 1 PB: Windows Explorer displays drive as practically infinite

const MIME_BY_EXT = {
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

const ERROR_STATUS_MAP = {
  ENOENT: 404,
  EEXIST: 412,
  EISDIR: 405,
  ENOTDIR: 409,
  EPERM: 403,
  EINVAL: 400,
  ELOCKED: 423,
};

const XML_ESCAPE_MAP = { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' };

function escapeXml(str) {
  return String(str).replace(/[<>&'"]/g, (ch) => XML_ESCAPE_MAP[ch]);
}

function encodeHref(nodePath, isDir) {
  const encoded = nodePath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return isDir && !encoded.endsWith('/') ? `${encoded}/` : encoded;
}

function formatPartTag(part) {
  return part.chat ? `${part.chat.type[0]}${part.chat.id || ''}.${part.msgId}` : part.msgId;
}

function formatEtag(node, size) {
  return `"${(node.parts || []).map(formatPartTag).join('-')}-${size}"`;
}

function clampMaxUploads(val) {
  if (val === undefined || val === null || val === '') return 4;
  const parsed = Math.trunc(Number(val));
  if (!Number.isFinite(parsed)) return 4;
  return Math.max(1, Math.min(10, parsed));
}

function parseByteRange(rangeHeader, size) {
  if (!rangeHeader || size <= 0) return { start: 0, end: size - 1, status: 200 };
  const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
  if (!match) return { start: 0, end: size - 1, status: 200 };
  let start = 0;
  let end = size - 1;
  if (match[1] === '') {
    start = Math.max(size - Number(match[2]), 0);
  }
  if (match[1] !== '') {
    start = Number(match[1]);
    if (match[2] !== '') end = Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return { invalid: true };
  return { start, end, status: 206 };
}

function buildDirectoryProps(node, totalUsedBytes) {
  let props = '<D:resourcetype><D:collection/></D:resourcetype>';
  if (node.path !== '/') return props;
  props += `<D:quota-used-bytes>${totalUsedBytes}</D:quota-used-bytes>`;
  props += `<D:quota-available-bytes>${FAKE_TOTAL_BYTES - totalUsedBytes}</D:quota-available-bytes>`;
  return props;
}

function buildFileProps(node) {
  const ext = path.extname(node.path).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  return `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${mime}</D:getcontenttype><D:getetag>${formatEtag(node, node.size)}</D:getetag>`;
}

function buildPropXml(node, prefix, totalUsedBytes) {
  const isDir = node.type === 'dir';
  const mtime = new Date(node.mtime || Date.now()).toUTCString();
  const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
  const name = node.path === '/' ? brand.rootDisplayName : baseOf(node.path);
  const fullPath = prefix ? (node.path === '/' ? `${prefix}/` : `${prefix}${node.path}`) : node.path;
  const typeProps = isDir ? buildDirectoryProps(node, totalUsedBytes) : buildFileProps(node);
  const baseProps = `<D:displayname>${escapeXml(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>${typeProps}<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>`;
  return `<D:response><D:href>${escapeXml(encodeHref(fullPath, isDir))}</D:href><D:propstat><D:prop>${baseProps}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function extractProppatchNames(body) {
  const ignored = new Set(['propertyupdate', 'set', 'prop', 'remove']);
  const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)]
    .map((m) => m[1])
    .filter((n) => !ignored.has(n));
  return [...new Set(names)];
}

function endStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.end(resolve);
  });
}

function writeBlocksToStream(stream, blocks) {
  let needDrain = false;
  for (let i = 0; i < blocks.length; i++) {
    if (!stream.write(blocks[i])) needDrain = true;
  }
  return needDrain;
}

class DriveServer {
  constructor({ index, storage, tmpDir, token, log, onActivity, onTransferComplete, ganchos, getMasterKey, getVaultEpoch, maxUploads }) {
    this.index = index;
    this.ganchos = ganchos || {};
    this.storage = storage;
    this.tmpDir = tmpDir;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.onTransferComplete = typeof onTransferComplete === 'function' ? onTransferComplete : () => {};
    this.getMasterKey = typeof getMasterKey === 'function' ? getMasterKey : () => null;
    this.getVaultEpoch = typeof getVaultEpoch === 'function' ? getVaultEpoch : () => 0;
    this.maxUploads = clampMaxUploads(maxUploads);
    this._activeUploads = 0;
    this._uploadQueue = [];
    this.server = null;
    this.port = 0;
    this.active = new Map();
    this._tmpInUse = new Set();
    this._tmpEmUso = this._tmpInUse;
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  setMaxUploads(n) {
    this.maxUploads = clampMaxUploads(n);
    this._drainUploadQueue();
    return this.maxUploads;
  }

  _acquireUploadSlot() {
    if (this._activeUploads < this.maxUploads) {
      this._activeUploads++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this._uploadQueue.push(resolve));
  }

  _releaseUploadSlot() {
    this._activeUploads = Math.max(0, this._activeUploads - 1);
    this._drainUploadQueue();
  }

  _drainUploadQueue() {
    while (this._activeUploads < this.maxUploads && this._uploadQueue.length > 0) {
      this._activeUploads++;
      const next = this._uploadQueue.shift();
      next();
    }
  }

  _removeOrphanPart(name) {
    if (!name.endsWith('.part')) return 0;
    const fullPath = path.join(this.tmpDir, name);
    if (this._tmpInUse.has(fullPath)) return 0;
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) return 0;
      fs.rmSync(fullPath, { force: true });
      return st.size;
    } catch {
      return 0;
    }
  }

  cleanupTempFiles() {
    let files = 0;
    let bytes = 0;
    let entries;
    try {
      entries = fs.readdirSync(this.tmpDir);
    } catch {
      return { arquivos: files, bytes };
    }
    for (const name of entries) {
      const freed = this._removeOrphanPart(name);
      if (!freed && !name.endsWith('.part')) continue;
      if (freed > 0) {
        files++;
        bytes += freed;
      }
    }
    if (files) this.log(`Limpeza de temporários: ${files} *.part órfão(s) removido(s), ${bytes} byte(s) liberado(s).`);
    return { arquivos: files, bytes };
  }

  _listenOnce(port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      srv.requestTimeout = 0;
      srv.headersTimeout = 60000;
      srv.keepAliveTimeout = 30000;
      const onError = (err) => {
        srv.removeAllListeners();
        reject(err);
      };
      srv.once('error', onError);
      srv.listen(port, '127.0.0.1', () => {
        srv.removeListener('error', onError);
        this.server = srv;
        this.port = srv.address().port;
        resolve(this.port);
      });
    });
  }

  async start(preferredPort = 0) {
    const port = Number.isInteger(preferredPort) && preferredPort > 0 ? preferredPort : 0;
    if (port <= 0) return this._listenOnce(0);
    try {
      return await this._listenOnce(port);
    } catch (err) {
      if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        this.log(`Porta WebDAV ${port} indisponível (${err.code}); usando porta aleatória.`);
        return this._listenOnce(0);
      }
      throw err;
    }
  }

  listen(port = 0) {
    return this.start(port);
  }

  close() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      const srv = this.server;
      this.server = null;
      this.port = 0;
      srv.close(() => resolve());
    });
  }

  _fail(res, err) {
    const code = ERROR_STATUS_MAP[err.code] || 500;
    if (code === 500) this.log('Erro:', err.stack || err.message);
    if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(String(err.message || err));
  }

  _track(type, name, total, relPath = '') {
    const id = crypto.randomBytes(4).toString('hex');
    const started = Date.now();
    const t = { id, type, name, path: relPath || '', done: 0, total, started, speedBps: 0 };
    t._amostraEm = started;
    t._amostraDone = 0;
    t._mudouEm = started;
    // Monotonic progress + EWMA (0.7/0.3) instantaneous speed over >= 250ms windows; resets on >3s stall.
    t.set = (done) => {
      const val = Number.isFinite(done) && done > t.done ? done : t.done;
      const now = Date.now();
      const stalled = now - t._mudouEm > 3000;
      if (val > t.done) t._mudouEm = now;
      t.done = val;
      const dt = now - t._amostraEm;
      if (dt < 250) return;
      t.speedBps = stalled ? 0 : t.speedBps * 0.7 + (((val - t._amostraDone) * 1000) / dt) * 0.3;
      t._amostraEm = now;
      t._amostraDone = val;
    };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }

  _untrack(tracker) {
    this.active.delete(tracker.id);
    this.onActivity();
  }

  _rawPathname(rawUrl) {
    const url = new URL(rawUrl, 'http://x');
    try {
      return decodeURIComponent(url.pathname);
    } catch {
      return url.pathname;
    }
  }

  _stripTokenPrefix(pathname) {
    if (!this.token) return { matched: false, path: norm(pathname) };
    const prefix = `/${this.token}`;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return { matched: true, path: norm(pathname.slice(prefix.length) || '/') };
    }
    return { matched: false, path: norm(pathname) };
  }

  _pathOf(req) {
    return this._stripTokenPrefix(this._rawPathname(req.url)).path;
  }

  _isAuthorized(req, stripped) {
    if (!this.token) return true;
    const auth = req.headers.authorization || '';
    return auth === `Bearer ${this.token}` || stripped.matched;
  }

  async _handle(req, res) {
    const stripped = this._stripTokenPrefix(this._rawPathname(req.url));
    if (!this._isAuthorized(req, stripped)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
      return res.end();
    }
    req._urlPrefix = stripped.matched ? `/${this.token}` : '';
    const reqPath = stripped.path;
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');
    return this._dispatchMethod(req, res, reqPath);
  }

  _dispatchMethod(req, res, reqPath) {
    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, reqPath);
      case 'PROPPATCH': return this._proppatch(req, res, reqPath);
      case 'GET':
      case 'HEAD': return this._get(req, res, reqPath);
      case 'PUT': return this._put(req, res, reqPath);
      case 'DELETE': return this._delete(req, res, reqPath);
      case 'MKCOL': return this._mkcol(req, res, reqPath);
      case 'MOVE':
      case 'COPY': return this._moveCopy(req, res, reqPath);
      case 'LOCK': return this._lock(req, res, reqPath);
      case 'UNLOCK':
        res.writeHead(204);
        return res.end();
      default:
        res.writeHead(405);
        return res.end();
    }
  }

  _readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
  }

  _notifyListingHook(children) {
    if (!this.ganchos.aoListar) return;
    try {
      this.ganchos.aoListar(children.filter((c) => c.type === 'file'));
    } catch {}
  }

  async _propfind(req, res, reqPath) {
    await this._readBody(req);
    const node = this.index.get(reqPath);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    const prefix = req._urlPrefix || '';
    const usedBytes = this.index.stats().bytes;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += buildPropXml(node, prefix, usedBytes);
    if (depth > 0 && node.type === 'dir') {
      const children = this.index.list(reqPath);
      for (const child of children) xml += buildPropXml(child, prefix, usedBytes);
      this._notifyListingHook(children);
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, reqPath) {
    const body = await this._readBody(req);
    const node = this.index.get(reqPath);
    if (!node) { res.writeHead(404); return res.end(); }
    const prefix = req._urlPrefix || '';
    const fullPath = prefix ? (node.path === '/' ? `${prefix}/` : `${prefix}${node.path}`) : node.path;
    const props = extractProppatchNames(body)
      .map((name) => `<Z:${name} xmlns:Z="urn:schemas-microsoft-com:"/>`)
      .join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(encodeHref(fullPath, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  _serveDirectoryHtml(req, res, node) {
    const items = this.index.list(node.path)
      .map((c) => `<li><a href="${escapeXml(encodeHref(c.path, c.type === 'dir'))}">${escapeXml(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`)
      .join('');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${escapeXml(node.path)}</h3><ul>${items}</ul>`);
  }

  _resolveFileKey(res, node) {
    if (!node.wrappedKey) return { ok: true, fileKey: null };
    const masterKey = this.getMasterKey();
    if (!masterKey) {
      res.writeHead(423, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Cofre bloqueado');
      return { ok: false };
    }
    try {
      return { ok: true, fileKey: cryptoMod.unwrapFileKey(masterKey, node.wrappedKey, node.fileId) };
    } catch (e) {
      this.log('Falha ao decifrar chave do arquivo', node.path, e.message);
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Chave do arquivo inválida');
      return { ok: false };
    }
  }

  _buildDownloadHeaders(node, size, rangeInfo) {
    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : rangeInfo.end - rangeInfo.start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime).toUTCString(),
      ETag: formatEtag(node, size),
    };
    if (rangeInfo.status === 206) {
      headers['Content-Range'] = `bytes ${rangeInfo.start}-${rangeInfo.end}/${size}`;
    }
    return headers;
  }

  async _streamPartSlice(res, node, part, partIndex, slice, state) {
    const cryptoCtx = state.fileKey ? { fileKey: state.fileKey, fileId: node.fileId, partIndex } : null;
    for await (const buf of this.storage.readRange(part, slice.s, slice.e, cryptoCtx)) {
      if (state.aborted) break;
      if (node.wrappedKey && (this.getVaultEpoch() !== state.startEpoch || !this.getMasterKey())) {
        state.aborted = true;
        res.destroy(Object.assign(new Error('Cofre bloqueado durante leitura'), { code: 'ELOCKED' }));
        break;
      }
      state.tracker.set(state.tracker.done + buf.length);
      if (Date.now() - (state.tracker.aviso || 0) > 1000) {
        state.tracker.aviso = Date.now();
        this.onActivity();
      }
      if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
    }
  }

  async _streamDownload(res, node, start, end, fileKey, startEpoch) {
    const tracker = this._track('baixando', baseOf(node.path), end - start + 1, node.path);
    const state = { aborted: false, fileKey, startEpoch, tracker };
    res.on('close', () => { state.aborted = true; });
    try {
      let partStart = 0;
      const parts = node.parts || [];
      for (let i = 0; i < parts.length && !state.aborted; i++) {
        const part = parts[i];
        const partEnd = partStart + part.size - 1;
        if (partEnd >= start && partStart <= end) {
          const slice = { s: Math.max(start, partStart) - partStart, e: Math.min(end, partEnd) - partStart };
          await this._streamPartSlice(res, node, part, i, slice, state);
        }
        partStart += part.size;
      }
      if (state.aborted) return;
      res.end();
      this.onTransferComplete({
        id: tracker.id,
        type: 'concluído',
        direction: 'download',
        name: tracker.name,
        path: node.path,
        done: tracker.done || (end - start + 1),
        total: end - start + 1,
        started: tracker.started,
        finishedAt: Date.now(),
        ts: Date.now(),
      });
    } catch (e) {
      this.log('Falha ao ler', node.path, e.message);
      res.destroy(e);
    } finally {
      this._untrack(tracker);
    }
  }

  async _get(req, res, reqPath) {
    const node = this.index.get(reqPath);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') return this._serveDirectoryHtml(req, res, node);

    const startEpoch = this.getVaultEpoch();
    const keyRes = this._resolveFileKey(res, node);
    if (!keyRes.ok) return;

    try {
      const size = node.size || 0;
      const rangeInfo = parseByteRange(req.headers.range, size);
      if (rangeInfo.invalid) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      if (req.method !== 'HEAD' && size > 0 && typeof this.storage?.readRange !== 'function') {
        res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Telegram ainda conectando');
      }
      res.writeHead(rangeInfo.status, this._buildDownloadHeaders(node, size, rangeInfo));
      if (req.method === 'HEAD' || size === 0) return res.end();
      await this._streamDownload(res, node, rangeInfo.start, rangeInfo.end, keyRes.fileKey, startEpoch);
    } finally {
      if (keyRes.fileKey) keyRes.fileKey.fill(0);
    }
  }

  _validatePutTarget(req, res, reqPath) {
    if (reqPath === '/') { req.resume(); res.writeHead(405); res.end(); return { ok: false }; }
    const parent = this.index.get(parentOf(reqPath));
    if (!parent || parent.type !== 'dir') { req.resume(); res.writeHead(409); res.end('Pasta pai não existe'); return { ok: false }; }
    const existing = this.index.get(reqPath);
    if (existing && existing.type === 'dir') { req.resume(); res.writeHead(405); res.end(); return { ok: false }; }
    if (!this.getMasterKey()) {
      req.resume();
      res.writeHead(423, { Connection: 'close', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Cofre bloqueado');
      return { ok: false };
    }
    if (typeof this.storage?.uploadFile !== 'function') {
      req.resume();
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Telegram ainda conectando');
      return { ok: false };
    }
    return { ok: true, existing };
  }

  _openPutPart(state) {
    const partIndex = state.nextPartIndex++;
    const filePath = path.join(this.tmpDir, `${state.tmpId}.${partIndex}.part`);
    const stream = fs.createWriteStream(filePath);
    const enc = new cryptoMod.ChunkEncryptor({ fileKey: state.fileKey, fileId: state.fileId, partIndex });
    this._tmpInUse.add(filePath);
    state.cur = { filePath, stream, enc, partIndex, plainSize: 0 };
    state.partsMeta.push(state.cur);
  }

  _finalizePutPart(partObj, state) {
    if (!partObj) return;
    writeBlocksToStream(partObj.stream, partObj.enc.flush());
    partObj.plainSize = partObj.enc.plainSize;
    partObj.encSize = partObj.enc.encSize;
    state.totalEnc += partObj.encSize;
    state.ends.push(endStream(partObj.stream));
  }

  _processIncomingChunk(req, state, chunk, onStreamError) {
    let off = 0;
    while (off < chunk.length) {
      if (!state.cur) {
        this._openPutPart(state);
        state.cur.stream.on('error', onStreamError);
      }
      const take = Math.min(chunk.length - off, PART_PLAIN_MAX - state.cur.plainSize);
      const blocks = state.cur.enc.push(chunk.subarray(off, off + take));
      const needDrain = writeBlocksToStream(state.cur.stream, blocks);
      state.cur.plainSize += take;
      state.totalPlain += take;
      off += take;
      state.tRecv.set(state.totalPlain);
      this._handlePartBoundaryOrDrain(req, state, needDrain);
    }
  }

  _handlePartBoundaryOrDrain(req, state, needDrain) {
    if (state.cur.plainSize >= PART_PLAIN_MAX) {
      const donePart = state.cur;
      state.cur = null;
      this._finalizePutPart(donePart, state);
      return;
    }
    if (!needDrain) return;
    const stream = state.cur.stream;
    req.pause();
    stream.once('drain', () => req.resume());
  }

  _receivePutBody(req, state) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      req.on('error', fail);
      req.on('aborted', () => fail(new Error('Envio cancelado')));
      req.on('close', () => { if (!req.complete) fail(new Error('Envio cancelado')); });
      req.on('data', (chunk) => {
        if (settled) return;
        try { this._processIncomingChunk(req, state, chunk, fail); } catch (err) { fail(err); }
      });
      req.on('end', () => {
        if (settled) return;
        try {
          const lastPart = state.cur;
          state.cur = null;
          this._finalizePutPart(lastPart, state);
          Promise.all(state.ends).then(() => { settled = true; resolve(); }, fail);
        } catch (err) { fail(err); }
      });
    });
  }

  async _receiveAndEncryptPut(req, state) {
    try {
      await this._receivePutBody(req, state);
    } catch (e) {
      if (state.cur) {
        const dangling = state.cur;
        state.cur = null;
        try { dangling.stream.destroy(); } catch {}
      }
      await Promise.allSettled(state.ends);
      throw e;
    } finally {
      this._untrack(state.tRecv);
    }
  }

  async _uploadEncryptedParts(reqPath, state, isCancelled) {
    const name = baseOf(reqPath);
    await this._acquireUploadSlot();
    try {
      if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      const tracker = this._track('enviando', name, state.totalEnc, reqPath);
      try {
        state.ref = this.ganchos.canalPara ? await this.ganchos.canalPara(reqPath) : null;
        await this._sendPartsSequentially(state, tracker, isCancelled);
        return { id: tracker.id, started: tracker.started };
      } finally {
        this._untrack(tracker);
      }
    } finally {
      this._releaseUploadSlot();
    }
  }

  async _sendPartsSequentially(state, tracker, isCancelled) {
    let sent = 0;
    for (const pt of state.partsMeta) {
      if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      if (pt.plainSize === 0 || pt.encSize === 0) continue;
      const partName = `${state.fileId}.p${pt.partIndex}.bin`;
      const res = await this.storage.uploadFile(
        pt.filePath,
        partName,
        '',
        (frac) => tracker.set(sent + Math.round(frac * pt.encSize)),
        state.ref
      );
      sent += pt.encSize;
      const entry = { msgId: res.msgId, size: pt.plainSize, encSize: pt.encSize };
      if (state.ref) Object.assign(entry, { chat: state.ref, dono: true });
      state.uploadedParts.push(entry);
    }
  }

  async _rollbackUploadedParts(uploadedParts, ref) {
    if (!uploadedParts.length || typeof this.storage?.deleteMessages !== 'function') return;
    try {
      await this.storage.deleteMessages(uploadedParts.map((x) => x.msgId), ref);
    } catch (err) {
      this.log('Não consegui apagar partes enviadas', err.message);
    }
  }

  _cleanupPutParts(partsMeta) {
    for (const pt of partsMeta) {
      this._tmpInUse.delete(pt.filePath);
      fs.rm(pt.filePath, { force: true }, () => {});
    }
  }

  async _put(req, res, reqPath) {
    const check = this._validatePutTarget(req, res, reqPath);
    if (!check.ok) return;

    const masterKey = this.getMasterKey();
    const startEpoch = this.getVaultEpoch();
    const fileId = crypto.randomUUID();
    const fileKey = cryptoMod.generateFileKey();
    const state = {
      fileId,
      fileKey,
      tmpId: crypto.randomBytes(6).toString('hex'),
      partsMeta: [],
      uploadedParts: [],
      ref: null,
      totalPlain: 0,
      totalEnc: 0,
      cur: null,
      nextPartIndex: 0,
      ends: [],
      tRecv: this._track('recebendo', baseOf(reqPath), Number(req.headers['content-length']) || 0, reqPath),
    };

    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) aborted = true; });
    const isCancelled = () => aborted || req.aborted || res.destroyed;

    try {
      const wrappedKey = cryptoMod.wrapFileKey(masterKey, fileKey, fileId);
      await this._receiveAndEncryptPut(req, state);
      const transfer = await this._uploadEncryptedParts(reqPath, state, isCancelled);
      if (isCancelled()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
      if (this.getVaultEpoch() !== startEpoch || !this.getMasterKey()) {
        throw Object.assign(new Error('O cofre foi bloqueado ou alterado durante o envio.'), { code: 'ELOCKED' });
      }
      const oldParts = this.index.putFile(reqPath, { size: state.totalPlain, parts: state.uploadedParts, fileId, wrappedKey });
      await this._deleteOrphans(oldParts);
      this.onTransferComplete({
        id: transfer.id,
        type: 'concluído',
        direction: 'upload',
        name: baseOf(reqPath),
        path: reqPath,
        done: state.totalEnc,
        total: state.totalEnc,
        started: transfer.started,
        finishedAt: Date.now(),
        ts: Date.now(),
      });
      res.writeHead(check.existing ? 204 : 201);
      res.end();
    } catch (e) {
      await this._rollbackUploadedParts(state.uploadedParts, state.ref);
      throw e;
    } finally {
      fileKey.fill(0);
      this._cleanupPutParts(state.partsMeta);
    }
  }

  _groupOrphanParts(parts) {
    const used = this.index.usedTags();
    const groups = new Map();
    for (const part of parts) {
      if (part.chat && !part.dono) continue;
      if (used.has(tagMsg(part))) continue;
      const key = part.chat ? JSON.stringify(part.chat) : '';
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(part.msgId);
    }
    return groups;
  }

  async _deleteOrphans(parts) {
    if (!parts || !parts.length) return;
    const groups = this._groupOrphanParts(parts);
    for (const [key, ids] of groups) {
      try {
        await this.storage.deleteMessages([...ids], key ? JSON.parse(key) : null);
      } catch (e) {
        this.log('Não consegui apagar mensagens antigas', e.message);
      }
    }
  }

  async _delete(req, res, reqPath) {
    if (!this.storage) {
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Telegram ainda conectando');
    }
    const keep = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(reqPath) : false;
    const removed = this.index.remove(reqPath);
    if (!keep) await this._deleteOrphans(removed);
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, reqPath) {
    await this._readBody(req);
    if (this.index.get(reqPath)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(reqPath));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(reqPath);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(reqPath);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, reqPath) {
    if (!this.storage) {
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Telegram ainda conectando');
    }
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Sem Destination'); }
    let dest;
    try {
      dest = this._stripTokenPrefix(this._rawPathname(destHeader)).path;
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(reqPath, dest, overwrite) : this.index.copy(reqPath, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(reqPath, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, reqPath) {
    await this._readBody(req);
    const token = `opaquelocktoken:${crypto.randomUUID()}`;
    if (!this.index.get(reqPath)) {
      const parent = this.index.get(parentOf(reqPath));
      if (parent && parent.type === 'dir') this.index.putFile(reqPath, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }

  // Backward-compatible Portuguese alias
  limparTemporarios() {
    return this.cleanupTempFiles();
  }
}

module.exports = { DriveServer, PART_SIZE: PART_PLAIN_MAX, PART_SIZE_BLOCKS, PART_PLAIN_MAX };
