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

class DriveServer {
  constructor({ index, storage, tmpDir, token, log, onActivity, ganchos, getMasterKey, getVaultEpoch }) {
    this.index = index;
    this.ganchos = ganchos || {};
    this.storage = storage;
    this.tmpDir = tmpDir;
    this.token = token || null;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.getMasterKey = typeof getMasterKey === 'function' ? getMasterKey : () => null;
    this.getVaultEpoch = typeof getVaultEpoch === 'function' ? getVaultEpoch : () => 0;
    this.server = null;
    this.port = 0;
    this.active = new Map();
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60000;
      this.server.keepAliveTimeout = 30000;
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  close() { return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EINVAL: 400, ELOCKED: 423 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Erro:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  _track(type, name, total) {
    const id = crypto.randomBytes(4).toString('hex');
    const t = { id, type, name, done: 0, total, started: Date.now() };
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
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || size === 0) return res.end();

      const t = this._track('baixando', baseOf(node.path), end - start + 1);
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
              t.done += buf.length;
              if (Date.now() - (t.aviso || 0) > 1000) { t.aviso = Date.now(); this.onActivity(); }
              if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
            }
          }
          if (aborted) break;
          partStart += part.size;
        }
        if (!aborted) res.end();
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

    const closeStream = (stream) => new Promise((resolve, reject) => {
      stream.once('error', reject);
      stream.end(resolve);
    });

    const openPart = () => {
      const partIndex = nextPartIndex++;
      const filePath = path.join(this.tmpDir, `${tmpId}.${partIndex}.part`);
      const stream = fs.createWriteStream(filePath);
      const enc = new cryptoMod.ChunkEncryptor({ fileKey, fileId, partIndex });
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

    const tRecv = this._track('recebendo', baseOf(p), Number(req.headers['content-length']) || 0);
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
                tRecv.done = totalPlain;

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
      const tUp = this._track('enviando', name, totalEnc);
      try {
        ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
        let sent = 0;
        for (const pt of partsMeta) {
          if (pt.plainSize === 0 || pt.encSize === 0) continue;
          const partName = `${fileId}.p${pt.partIndex}.bin`;
          const r = await this.storage.uploadFile(
            pt.filePath,
            partName,
            '',
            (frac) => { tUp.done = sent + Math.round(frac * pt.encSize); },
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

      if (this.getVaultEpoch() !== startEpoch || !this.getMasterKey()) {
        throw Object.assign(new Error('O cofre foi bloqueado ou alterado durante o envio.'), { code: 'ELOCKED' });
      }

      const old = this.index.putFile(p, { size: totalPlain, parts: uploadedParts, fileId, wrappedKey });
      await this._deleteOrphans(old);
      res.writeHead(existing ? 204 : 201);
      res.end();
    } catch (e) {
      if (uploadedParts.length) {
        this.storage.deleteMessages(uploadedParts.map((x) => x.msgId), ref).catch(() => {});
      }
      throw e;
    } finally {
      fileKey.fill(0);
      for (const pt of partsMeta) {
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
