'use strict';
// Servidor WebDAV local (127.0.0.1) que expõe o índice + Telegram como sistema de arquivos.
// Envio cifrado em blocos alinhados de 1 MiB (AES-256-GCM) e leitura/Range decifrada sob demanda.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, parentOf, baseOf, tagParte: tagMsg } = require('./index-store');
const brand = require('./brand');
const cryptoMod = require('./crypto');

const PART_SIZE_BLOCKS = 1800; // 1800 * 1 MiB = 1.887.436.800 B cifrados (< 2 GB Telegram)
const PART_PLAIN_MAX = PART_SIZE_BLOCKS * cryptoMod.PLAIN_BLOCK_SIZE;
const FAKE_TOTAL = 1024 ** 5; // 1 PB: o Windows mostra a unidade como "infinita"

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const MIME = { '.txt': 'text/plain', '.html': 'text/html', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.zip': 'application/zip' };

const tagParte = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : x.msgId);

function clampMaxUploads(val) {
  if (val === undefined || val === null || val === '') return 4;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(10, n));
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
    this._tmpEmUso = new Set(); // .part abertos por um PUT em andamento (nunca limpar)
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

  // Apaga os *.part órfãos de uploads interrompidos. Seguro no boot: nenhum PUT ativo.
  limparTemporarios() {
    let arquivos = 0;
    let bytes = 0;
    let entradas;
    try { entradas = fs.readdirSync(this.tmpDir); } catch { return { arquivos, bytes }; }
    for (const nome of entradas) {
      if (!nome.endsWith('.part')) continue;
      const full = path.join(this.tmpDir, nome);
      if (this._tmpEmUso.has(full)) continue;
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        fs.rmSync(full, { force: true });
        arquivos++;
        bytes += st.size;
      } catch {}
    }
    if (arquivos) this.log(`Limpeza de temporários: ${arquivos} *.part órfão(s) removido(s), ${bytes} byte(s) liberado(s).`);
    return { arquivos, bytes };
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
    if (port > 0) {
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
    return this._listenOnce(0);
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

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EINVAL: 400, ELOCKED: 423 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Erro:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  _track(type, name, total, relPath = '') {
    const id = crypto.randomBytes(4).toString('hex');
    const t = { id, type, name, path: relPath || '', done: 0, total, started: Date.now(), speedBps: 0 };
    t._amostraEm = t.started;
    t._amostraDone = 0;
    t._mudouEm = t.started;
    // Progresso monotônico + velocidade instantânea: EWMA 0,7/0,3, amostras de >= 250 ms;
    // 0 se o progresso ficar parado por mais de 3 s.
    t.set = (done) => {
      const v = Number.isFinite(done) && done > t.done ? done : t.done;
      const now = Date.now();
      const parado = now - t._mudouEm > 3000;
      if (v > t.done) t._mudouEm = now;
      t.done = v;
      const dt = now - t._amostraEm;
      if (dt < 250) return;
      t.speedBps = parado ? 0 : t.speedBps * 0.7 + (((v - t._amostraDone) * 1000) / dt) * 0.3;
      t._amostraEm = now;
      t._amostraDone = v;
    };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }
  _untrack(t) { this.active.delete(t.id); this.onActivity(); }

  _rawPathname(rawUrl) {
    const u = new URL(rawUrl, 'http://x');
    try { return decodeURIComponent(u.pathname); } catch { return u.pathname; }
  }

  _stripTokenPrefix(pathname) {
    if (!this.token) return { matched: false, path: norm(pathname) };
    const pre = '/' + this.token;
    if (pathname === pre || pathname.startsWith(pre + '/')) {
      return { matched: true, path: norm(pathname.slice(pre.length) || '/') };
    }
    return { matched: false, path: norm(pathname) };
  }

  _pathOf(req) {
    return this._stripTokenPrefix(this._rawPathname(req.url)).path;
  }

  async _handle(req, res) {
    const rawPath = this._rawPathname(req.url);
    const stripped = this._stripTokenPrefix(rawPath);
    if (this.token) {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${this.token}` && !stripped.matched) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
        return res.end();
      }
    }
    req._urlPrefix = stripped.matched ? '/' + this.token : '';
    const p = stripped.path;
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');
    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET': case 'HEAD': return this._get(req, res, p);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE': case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK': res.writeHead(204); return res.end();
      default: res.writeHead(405); return res.end();
    }
  }

  _readBody(req) {
    return new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch).toString('utf8'))); });
  }

  _propXml(node, prefix = '') {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? brand.rootDisplayName : baseOf(node.path);
    const fullPath = prefix ? (node.path === '/' ? prefix + '/' : prefix + node.path) : node.path;
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${FAKE_TOTAL - used}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype><D:getetag>"${(node.parts || []).map(tagParte).join('-')}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${esc(hrefOf(fullPath, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    const prefix = req._urlPrefix || '';
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node, prefix);
    if (depth > 0 && node.type === 'dir') {
      const filhos = this.index.list(p);
      for (const c of filhos) xml += this._propXml(c, prefix);
      if (this.ganchos.aoListar) { try { this.ganchos.aoListar(filhos.filter((c) => c.type === 'file')); } catch {} }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const prefix = req._urlPrefix || '';
    const fullPath = prefix ? (node.path === '/' ? prefix + '/' : prefix + node.path) : node.path;
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]).filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(fullPath, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _get(req, res, p) {
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }

    const startEpoch = this.getVaultEpoch();
    let fileKey = null;
    if (node.wrappedKey) {
      const masterKey = this.getMasterKey();
      if (!masterKey) {
        res.writeHead(423, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Cofre bloqueado');
      }
      try {
        fileKey = cryptoMod.unwrapFileKey(masterKey, node.wrappedKey, node.fileId);
      } catch (e) {
        this.log('Falha ao decifrar chave do arquivo', node.path, e.message);
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Chave do arquivo inválida');
      }
    }

    try {
      const size = node.size || 0;
      let start = 0, end = size - 1, status = 200;
      const range = req.headers.range;
      if (range && size > 0) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
          if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
          else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
          if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
          status = 206;
        }
      }
      const ext = path.extname(node.path).toLowerCase();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': size === 0 ? 0 : end - start + 1,
        'Accept-Ranges': 'bytes',
        'Last-Modified': new Date(node.mtime).toUTCString(),
        ETag: `"${(node.parts || []).map(tagParte).join('-')}-${size}"`,
      };
      if (req.method !== 'HEAD' && size > 0 && (!this.storage || typeof this.storage.readRange !== 'function')) {
        res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Telegram ainda conectando');
      }
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || size === 0) return res.end();

      const t = this._track('baixando', baseOf(node.path), end - start + 1, node.path);
      let aborted = false;
      res.on('close', () => { aborted = true; });
      try {
        let partStart = 0;
        const parts = node.parts || [];
        for (let partIndex = 0; partIndex < parts.length; partIndex++) {
          const part = parts[partIndex];
          const partEnd = partStart + part.size - 1;
          if (partEnd >= start && partStart <= end) {
            const s = Math.max(start, partStart) - partStart;
            const e = Math.min(end, partEnd) - partStart;
            const cryptoCtx = fileKey ? { fileKey, fileId: node.fileId, partIndex } : null;
            for await (const buf of this.storage.readRange(part, s, e, cryptoCtx)) {
              if (aborted) break;
              if (node.wrappedKey && (this.getVaultEpoch() !== startEpoch || !this.getMasterKey())) {
                aborted = true;
                res.destroy(Object.assign(new Error('Cofre bloqueado durante leitura'), { code: 'ELOCKED' }));
                break;
              }
              t.set(t.done + buf.length);
              if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); }
              if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
            }
          }
          if (aborted) break;
          partStart += part.size;
        }
        if (!aborted) {
          res.end();
          this.onTransferComplete({
            id: t.id,
            type: 'concluído',
            direction: 'download',
            name: t.name,
            path: node.path,
            done: t.done || (end - start + 1),
            total: end - start + 1,
            started: t.started,
            finishedAt: Date.now(),
            ts: Date.now(),
          });
        }
      } catch (e) {
        this.log('Falha ao ler', node.path, e.message);
        res.destroy(e);
      } finally { this._untrack(t); }
    } finally {
      if (fileKey) fileKey.fill(0);
    }
  }

  async _put(req, res, p) {
    if (p === '/') { req.resume(); res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') { req.resume(); res.writeHead(409); return res.end('Pasta pai não existe'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { req.resume(); res.writeHead(405); return res.end(); }

    const masterKey = this.getMasterKey();
    if (!masterKey) {
      req.resume();
      res.writeHead(423, { Connection: 'close', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Cofre bloqueado');
    }

    if (!this.storage || typeof this.storage.uploadFile !== 'function') {
      req.resume();
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Telegram ainda conectando');
    }

    const startEpoch = this.getVaultEpoch();
    const fileId = crypto.randomUUID();
    const fileKey = cryptoMod.generateFileKey();
    const tmpId = crypto.randomBytes(6).toString('hex');
    const partsMeta = []; // { filePath, partIndex, plainSize, encSize }
    const uploadedParts = [];
    let ref = null;
    let totalPlain = 0;
    let totalEnc = 0;
    let cur = null;
    let nextPartIndex = 0;
    const ends = [];

    // Cancelamento do cliente durante QUALQUER fase (inclusive o ENVIO): o loop de partes
    // checa antes de cada parte, apaga as já enviadas no DC e não grava no índice.
    let aborted = false;
    res.on('close', () => { if (!res.writableEnded) aborted = true; });
    const cancelado = () => aborted || req.aborted || res.destroyed;

    const closeStream = (stream) => new Promise((resolve, reject) => {
      stream.once('error', reject);
      stream.end(resolve);
    });

    const openPart = () => {
      const partIndex = nextPartIndex++;
      const filePath = path.join(this.tmpDir, `${tmpId}.${partIndex}.part`);
      const stream = fs.createWriteStream(filePath);
      const enc = new cryptoMod.ChunkEncryptor({ fileKey, fileId, partIndex });
      this._tmpEmUso.add(filePath);
      cur = { filePath, stream, enc, partIndex, plainSize: 0 };
      partsMeta.push(cur);
    };

    const writeBlocks = (stream, blocks) => {
      let needDrain = false;
      for (let i = 0; i < blocks.length; i++) {
        if (!stream.write(blocks[i])) needDrain = true;
      }
      return needDrain;
    };

    const finalizePart = (partObj) => {
      if (!partObj) return;
      const tailBlocks = partObj.enc.flush();
      writeBlocks(partObj.stream, tailBlocks);
      partObj.plainSize = partObj.enc.plainSize;
      partObj.encSize = partObj.enc.encSize;
      totalEnc += partObj.encSize;
      ends.push(closeStream(partObj.stream));
    };

    const tRecv = this._track('recebendo', baseOf(p), Number(req.headers['content-length']) || 0, p);
    try {
      const wrappedKey = cryptoMod.wrapFileKey(masterKey, fileKey, fileId);
      try {
        await new Promise((resolve, reject) => {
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
            try {
              let off = 0;
              while (off < chunk.length) {
                if (!cur) {
                  openPart();
                  cur.stream.on('error', fail);
                }
                const take = Math.min(chunk.length - off, PART_PLAIN_MAX - cur.plainSize);
                const slice = chunk.subarray(off, off + take);
                const blocks = cur.enc.push(slice);
                const needDrain = writeBlocks(cur.stream, blocks);
                cur.plainSize += take;
                totalPlain += take;
                off += take;
                tRecv.set(totalPlain);

                if (cur.plainSize >= PART_PLAIN_MAX) {
                  const donePart = cur;
                  cur = null;
                  finalizePart(donePart);
                } else if (needDrain) {
                  const s = cur.stream;
                  req.pause();
                  const resume = () => req.resume();
                  s.once('drain', resume);
                }
              }
            } catch (err) {
              fail(err);
            }
          });

          req.on('end', () => {
            if (settled) return;
            try {
              if (cur) {
                const lastPart = cur;
                cur = null;
                finalizePart(lastPart);
              }
              Promise.all(ends).then(() => { settled = true; resolve(); }, fail);
            } catch (err) {
              fail(err);
            }
          });
        });
      } catch (e) {
        if (cur) {
          const dangling = cur;
          cur = null;
          try { dangling.stream.destroy(); } catch {}
        }
        await Promise.allSettled(ends);
        throw e;
      } finally {
        this._untrack(tRecv);
      }

      const name = baseOf(p);
      let transferId = null;
      let transferStarted = Date.now();
      await this._acquireUploadSlot();
      let slotReleased = false;
      const releaseSlot = () => { if (!slotReleased) { slotReleased = true; this._releaseUploadSlot(); } };
      try {
        if (cancelado()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
        const tUp = this._track('enviando', name, totalEnc, p);
        transferId = tUp.id;
        transferStarted = tUp.started;
        try {
          ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
          let sent = 0;
          for (const pt of partsMeta) {
            if (cancelado()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });
            if (pt.plainSize === 0 || pt.encSize === 0) continue;
            const partName = `${fileId}.p${pt.partIndex}.bin`;
            const r = await this.storage.uploadFile(
              pt.filePath,
              partName,
              '',
              (frac) => { tUp.set(sent + Math.round(frac * pt.encSize)); },
              ref
            );
            sent += pt.encSize;
            uploadedParts.push(
              ref
                ? { msgId: r.msgId, size: pt.plainSize, encSize: pt.encSize, chat: ref, dono: true }
                : { msgId: r.msgId, size: pt.plainSize, encSize: pt.encSize }
            );
          }
        } finally {
          this._untrack(tUp);
        }
      } finally {
        releaseSlot();
      }

      if (cancelado()) throw Object.assign(new Error('Envio cancelado pelo cliente'), { code: 'ECONNABORTED' });

      if (this.getVaultEpoch() !== startEpoch || !this.getMasterKey()) {
        throw Object.assign(new Error('O cofre foi bloqueado ou alterado durante o envio.'), { code: 'ELOCKED' });
      }

      const old = this.index.putFile(p, { size: totalPlain, parts: uploadedParts, fileId, wrappedKey });
      await this._deleteOrphans(old);
      this.onTransferComplete({
        id: transferId,
        type: 'concluído',
        direction: 'upload',
        name,
        path: p,
        done: totalEnc,
        total: totalEnc,
        started: transferStarted,
        finishedAt: Date.now(),
        ts: Date.now(),
      });
      res.writeHead(existing ? 204 : 201);
      res.end();
    } catch (e) {
      if (uploadedParts.length && this.storage && typeof this.storage.deleteMessages === 'function') {
        try { await this.storage.deleteMessages(uploadedParts.map((x) => x.msgId), ref); }
        catch (err) { this.log('Não consegui apagar partes enviadas', err.message); }
      }
      throw e;
    } finally {
      fileKey.fill(0);
      for (const pt of partsMeta) {
        this._tmpEmUso.delete(pt.filePath);
        fs.rm(pt.filePath, { force: true }, () => {});
      }
    }
  }

  async _deleteOrphans(parts) {
    if (!parts || !parts.length) return;
    const used = this.index.usedTags();
    const grupos = new Map();
    for (const x of parts) {
      if (x.chat && !x.dono) continue;
      if (used.has(tagMsg(x))) continue;
      const k = x.chat ? JSON.stringify(x.chat) : '';
      if (!grupos.has(k)) grupos.set(k, new Set());
      grupos.get(k).add(x.msgId);
    }
    for (const [k, ids] of grupos) {
      try { await this.storage.deleteMessages([...ids], k ? JSON.parse(k) : null); } catch (e) { this.log('Não consegui apagar mensagens antigas', e.message); }
    }
  }

  async _delete(req, res, p) {
    if (!this.storage) {
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Telegram ainda conectando');
    }
    const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(p) : false;
    const removed = this.index.remove(p);
    if (!manter) await this._deleteOrphans(removed);
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(p);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    if (!this.storage) {
      res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Telegram ainda conectando');
    }
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Sem Destination'); }
    let dest;
    try { dest = this._stripTokenPrefix(this._rawPathname(destHeader)).path; } catch { res.writeHead(400); return res.end(); }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(p, dest, overwrite) : this.index.copy(p, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(p, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { DriveServer, PART_SIZE: PART_PLAIN_MAX, PART_SIZE_BLOCKS, PART_PLAIN_MAX };
