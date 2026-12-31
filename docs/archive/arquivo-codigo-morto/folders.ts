'use strict';
// Folder-to-private-channel sync (opt-in via config.pastasCanais === true).
import path from 'path';
import { keyOf, parentOf, baseOf, normalizePath } from './index-store';
import type { IndexPart } from './index-store';
import { sanitizeFileName, partKey, ROOT_SYNC_FOLDER } from './sync';

const CAPTION_WAIT_MS = 10 * 60 * 1000;
const partTagKey = (pt: IndexPart) => partKey(pt) || `tdc:${pt.msgId}`;

class FolderChannelSync {
  engine: any;
  pending: Set<string>;
  _creating: Map<string, Promise<any>>;
  _timer: ReturnType<typeof setTimeout> | null;

  constructor(engine: any) {
    this.engine = engine;
    this.pending = new Set();
    this._creating = new Map();
    this._timer = null;
  }

  get pendentes() { return this.pending; }
  get enabled() { return !!(this.engine && this.engine.config && this.engine.config.pastasCanais === true); }
  get index() { return this.engine.index; }
  get tg() { return this.engine.tg; }
  log(...args: unknown[]) { this.engine.log(...args); }

  folderMap(): Record<string, any> {
    const meta = this.index.meta;
    if (!meta.pastas || typeof meta.pastas !== 'object') meta.pastas = {};
    return meta.pastas;
  }

  topLevelFolder(p: string): string | null {
    const n = normalizePath(p);
    const seg = n.split('/')[1];
    if (!seg) return null;
    const top = '/' + seg;
    if (keyOf(top) === keyOf(ROOT_SYNC_FOLDER)) return null;
    return top;
  }

  entryFor(top: string | null): any | null {
    return top ? this.folderMap()[keyOf(top)] || null : null;
  }

  findByChannel(id: string): any | null {
    return Object.values(this.folderMap()).find((e: any) => e.ref && String(e.ref.id) === String(id)) || null;
  }

  async channelForPath(p: string): Promise<any | null> {
    if (!this.enabled) return null;
    const top = this.topLevelFolder(p);
    if (!top || normalizePath(p) === top) return null;
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return null;
    const entry = this.entryFor(top);
    if (entry && !entry.off) return entry.ref;
    return (await this._createChannelEntry(top)).ref;
  }

  _createChannelEntry(top: string): Promise<any> {
    const k = keyOf(top);
    if (this._creating.has(k)) return this._creating.get(k);
    const promise = this._doCreateChannelEntry(k, top).finally(() => this._creating.delete(k));
    this._creating.set(k, promise);
    return promise;
  }

  async _doCreateChannelEntry(k: string, top: string): Promise<any> {
    const existing = this.folderMap()[k];
    if (existing && existing.off) {
      existing.off = false;
      existing.at = Date.now();
      existing.lastId = 0;
      this.index.changed();
      this.log(`Pasta "${baseOf(top)}" ligada de novo ao canal "${existing.title}".`);
      return existing;
    }
    const title = baseOf(top);
    const ref = await this.tg.criarCanal(title);
    const entry = { path: top, title, ref, lastId: 0, at: Date.now() };
    this.folderMap()[k] = entry;
    this.index.changed();
    this.log(`Canal privado "${title}" criado para a pasta ${top}.`);
    return entry;
  }

  onFolderCreated(p: string) {
    if (!this.enabled) return;
    const top = this.topLevelFolder(p);
    if (!top) return;
    this.pending.add(top);
    this._schedule();
  }

  onMoved(from: string, to: string, isCopy: boolean) {
    if (!this.enabled) return;
    const fromTop = this.topLevelFolder(from);
    const toTop = this.topLevelFolder(to);
    const entry = this.entryFor(fromTop);
    if (!isCopy && entry && normalizePath(from) === fromTop) {
      if (this._handleTopFolderMove(entry, fromTop, to, toTop)) return;
    }
    if (!toTop) return;
    this.pending.add(toTop);
    this._schedule();
  }

  _handleTopFolderMove(entry: any, fromTop: string, to: string, toTop: string | null): boolean {
    if (toTop && normalizePath(to) === toTop) {
      delete this.folderMap()[keyOf(fromTop)];
      entry.path = toTop;
      entry.title = baseOf(toTop);
      entry.at = Date.now();
      this.folderMap()[keyOf(toTop)] = entry;
      this.index.changed();
      this._renameRemoteChannelIfActive(entry);
      return true;
    }
    entry.off = true;
    entry.at = Date.now();
    this.index.changed();
    return false;
  }

  _renameRemoteChannelIfActive(entry: any): void {
    if (entry.off) return;
    this.tg.renomearCanal(entry.ref, entry.title)
      .then(() => this.log(`Canal renomeado para "${entry.title}".`))
      .catch((err: any) => this.log('Não consegui renomear o canal:', err.errorMessage || err.message));
  }

  beforeDelete(p: string): boolean {
    if (!this.enabled) return false;
    const top = this.topLevelFolder(p);
    const entry = this.entryFor(top);
    if (!entry || normalizePath(p) !== top || entry.off) return false;
    entry.off = true;
    entry.at = Date.now();
    this.index.changed();
    this.log(`Pasta "${baseOf(top)}" tirada da unidade. O canal "${entry.title}" e os arquivos continuam no Telegram (dá para trazer de volta na aba Sincronizar).`);
    return true;
  }

  _schedule() {
    if (!this.enabled) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.processPending().catch((err) => this.log('Pastas:', err.errorMessage || err.message)), 8000);
  }

  async processPending() {
    if (!this.enabled) return;
    const list = [...this.pending];
    this.pending.clear();
    for (const top of list) {
      await this._processSinglePendingFolder(top);
    }
  }

  async _processSinglePendingFolder(top: string) {
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return;
    const entry = this.entryFor(top);
    const ref = entry && !entry.off ? entry.ref : (await this._createChannelEntry(top)).ref;
    await this.relocateFolder(top, ref);
  }

  async relocateFolder(top: string, ref: any) {
    if (!this.enabled) return;
    const groups = this._groupPartsOutsideChannel(keyOf(top), ref);
    let moved = 0;
    for (const [originKey, items] of groups) {
      moved += await this._forwardGroupBatches(originKey, items, ref);
    }
    if (moved) this.log(`${moved} arquivo(s) guardado(s) no canal da pasta ${top}.`);
  }

  _groupPartsOutsideChannel(dirKey: string, ref: any): Map<string, any[]> {
    const groups = new Map<string, any[]>();
    const walk = (k: string): void => {
      for (const ck of this.index.children.get(k) || []) {
        this._collectNodePartsForChannel(this.index.nodes.get(ck), ck, ref, groups, walk);
      }
    };
    walk(dirKey);
    return groups;
  }

  _collectNodePartsForChannel(node: any, key: string, ref: any, groups: Map<string, any[]>, walk: (k: string) => void): void {
    if (!node) return;
    if (node.type === 'dir') { walk(key); return; }
    (node.parts || []).forEach((pt: any, idx: number) => {
      if (pt.chat && pt.chat.type === 'channel' && String(pt.chat.id) === String(ref.id)) return;
      const originKey = pt.chat ? JSON.stringify(pt.chat) : 'tdc';
      if (!groups.has(originKey)) groups.set(originKey, []);
      groups.get(originKey)!.push({ n: node, i: idx });
    });
  }

  async _forwardGroupBatches(originKey: string, items: any[], ref: any): Promise<number> {
    const fromRef = originKey === 'tdc' ? null : JSON.parse(originKey);
    let moved = 0;
    for (let i = 0; i < items.length; i += 100) {
      moved += await this._forwardBatch(fromRef, items.slice(i, i + 100), ref);
    }
    return moved;
  }

  async _forwardBatch(fromRef: any, batch: any[], ref: any): Promise<number> {
    let forwarded: any[] | null;
    try {
      forwarded = await this.tg.encaminhar(fromRef, batch.map((x) => x.n.parts[x.i].msgId), ref);
    } catch (err: any) {
      this.log('Não consegui levar arquivos para o canal da pasta:', err.errorMessage || err.message);
      return 0;
    }
    const oldParts: any[] = [];
    let moved = 0;
    batch.forEach((x, idx) => {
      if (!forwarded[idx]) return;
      const old = x.n.parts[x.i];
      oldParts.push(old);
      x.n.parts[x.i] = { ...old, msgId: forwarded[idx], chat: ref, dono: true };
      moved++;
    });
    this.index.changed();
    await this.engine.apagarOrfas(oldParts);
    return moved;
  }

  async detectChannels() {
    if (!this.enabled) return;
    const channels = await this.tg.meusCanais();
    const syncChats = this.index.meta.sync?.chats || {};
    const seen = new Set();
    for (const ch of channels) {
      seen.add(String(ch.id));
      this._reconcileRemoteChannel(ch, syncChats);
    }
    await this._markDeletedRemoteChannels(seen);
  }

  _reconcileRemoteChannel(ch, syncChats) {
    const entry = this.findByChannel(ch.id);
    if (entry) { this._updateExistingChannelTitle(entry, ch); return; }
    if (syncChats['c' + ch.id] && syncChats['c' + ch.id].on) return;
    this._registerDiscoveredChannel(ch);
  }

  _updateExistingChannelTitle(entry, ch) {
    if (entry.off || ch.title === entry.title) return;
    const renamed = '/' + sanitizeFileName(ch.title, 'Canal');
    if (keyOf(renamed) !== keyOf(entry.path) && !this.index.get(renamed) && this.index.get(entry.path)) {
      this.index.move(entry.path, renamed);
      delete this.folderMap()[keyOf(entry.path)];
      this.folderMap()[keyOf(renamed)] = entry;
      this.log(`Canal renomeado no Telegram: pasta ${entry.path} agora é ${renamed}.`);
      entry.path = renamed;
    }
    entry.title = ch.title;
    entry.at = Date.now();
    this.index.changed();
  }

  _registerDiscoveredChannel(ch) {
    let p = '/' + sanitizeFileName(ch.title, 'Canal');
    const existing = this.index.get(p);
    if (existing && existing.type !== 'dir') return;
    const occupied = this.entryFor(p);
    if (occupied && !occupied.off) {
      p = p + ' (canal)';
      if (this.index.get(p) || this.entryFor(p)) return;
    }
    this.index.mkdirp(p, true);
    this.folderMap()[keyOf(p)] = {
      path: this.index.get(p).path,
      title: ch.title,
      ref: { type: 'channel', id: String(ch.id), hash: String(ch.hash) },
      lastId: 0,
      at: Date.now(),
    };
    this.index.changed();
    this.log(`Canal privado "${ch.title}" encontrado: virou a pasta ${p} na unidade.`);
  }

  async _markDeletedRemoteChannels(seen) {
    for (const entry of Object.values(this.folderMap())) {
      if (entry.off || seen.has(String(entry.ref.id))) continue;
      if (await this.tg.canalExiste(entry.ref)) continue;
      entry.off = true;
      entry.apagado = true;
      entry.at = Date.now();
      if (this.index.get(entry.path)) this.index.remove(entry.path);
      this.index.changed();
      this.log(`O canal "${entry.title}" foi apagado no Telegram: a pasta ${entry.path} saiu da unidade.`);
    }
  }

  async importChannels() {
    if (!this.enabled) return 0;
    const known = this._collectKnownPartTags();
    let total = 0;
    for (const entry of Object.values(this.folderMap())) {
      if (entry.off) continue;
      total += await this._importSingleChannel(entry, known);
    }
    return total;
  }

  _collectKnownPartTags() {
    const known = new Set();
    for (const node of this.index.nodes.values()) {
      if (node.type !== 'file') continue;
      for (const pt of node.parts || []) known.add(partTagKey(pt));
    }
    return known;
  }

  async _importSingleChannel(entry, known) {
    if (!this.index.get(entry.path)) this.index.mkdirp(entry.path, true);
    const ck = 'c' + entry.ref.id;
    const state = { maxId: entry.lastId || 0, count: 0, minDeferred: Infinity };
    for await (const item of this.tg.varrerCanal(entry.ref, entry.lastId || 0)) {
      this._processScannedChannelMessage(entry, ck, item, known, state);
    }
    const nextLastId = state.minDeferred !== Infinity
      ? Math.max(entry.lastId || 0, Math.min(state.maxId, state.minDeferred - 1))
      : state.maxId;
    if (nextLastId !== entry.lastId) {
      entry.lastId = nextLastId;
      this.index.changed();
    }
    if (state.count) this.log(`Canal "${entry.title}": ${state.count} arquivo(s) novo(s) na pasta ${entry.path}.`);
    return state.count;
  }

  _processScannedChannelMessage(entry, ck, { msg, info }, known, state) {
    state.maxId = Math.max(state.maxId, msg.id);
    if (!info || known.has(`${ck}:${msg.id}`)) return;
    const dest = this._resolveChannelMessageDest(entry, msg, info, state);
    if (!dest) return;
    const dir = parentOf(dest);
    const dirNode = this.index.get(dir);
    if (dirNode && dirNode.type !== 'dir') return;
    this.index.mkdirp(dir, true);
    const finalPath = this._uniqueDestPath(dest);
    const part = { msgId: msg.id, size: info.size, chat: entry.ref, dono: true };
    if (info.thumb) part.thumb = info.thumb;
    this.index.putFile(finalPath, { size: info.size, parts: [part], mtime: (msg.date || 0) * 1000 || Date.now() });
    known.add(`${ck}:${msg.id}`);
    state.count++;
  }

  _resolveChannelMessageDest(entry, msg, info, state) {
    const caption = String(msg.message || '');
    const defaultDest = `${entry.path}/${sanitizeFileName(info.name, `arquivo_${msg.id}`)}`;
    if (!caption.startsWith('📁 ')) return defaultDest;
    if (/\(parte \d+\/\d+\)$/.test(caption)) return null;
    if (Date.now() - msg.date * 1000 < CAPTION_WAIT_MS) {
      state.minDeferred = Math.min(state.minDeferred, msg.id);
      return null;
    }
    const rel = normalizePath(caption.slice(2).trim()).split('/').slice(2).join('/');
    if (!rel) return defaultDest;
    return `${entry.path}/${rel.split('/').map((s) => sanitizeFileName(s)).join('/')}`;
  }

  _uniqueDestPath(dest) {
    if (!this.index.get(dest)) return dest;
    const ext = path.posix.extname(dest);
    const base = dest.slice(0, dest.length - ext.length);
    for (let i = 2; ; i++) {
      const candidate = `${base} (${i})${ext}`;
      if (!this.index.get(candidate)) return candidate;
    }
  }

  async verifyDeleted() {
    if (!this.enabled) return;
    for (const entry of Object.values(this.folderMap())) {
      if (!entry.off) await this._verifyDeletedInChannel(entry);
    }
  }

  async _verifyDeletedInChannel(entry) {
    const items = this._collectChannelOwnedParts(keyOf(entry.path), entry.ref.id);
    const vanished = await this._findMissingRemotePaths(entry.ref, items);
    for (const p of vanished) {
      if (!this.index.get(p)) continue;
      const leftovers = this.index.remove(p);
      await this.engine.apagarOrfas(leftovers.filter((pt) => !(pt.chat && String(pt.chat.id) === String(entry.ref.id))));
    }
    if (vanished.size) this.log(`Canal "${entry.title}": ${vanished.size} arquivo(s) apagado(s) no Telegram saíram da pasta.`);
  }

  _collectChannelOwnedParts(dirKey, channelId) {
    const items = [];
    const walk = (k) => {
      for (const ck of this.index.children.get(k) || []) {
        const node = this.index.nodes.get(ck);
        if (!node) continue;
        if (node.type === 'dir') { walk(ck); continue; }
        for (const pt of node.parts || []) {
          if (pt.chat && String(pt.chat.id) === String(channelId)) items.push({ n: node, id: pt.msgId });
        }
      }
    };
    walk(dirKey);
    return items;
  }

  async _findMissingRemotePaths(ref, items) {
    const missing = new Set();
    for (let i = 0; i < items.length; i += 100) {
      const batch = items.slice(i, i + 100);
      const exists = await this.tg.mensagensExistem(ref, batch.map((x) => x.id));
      batch.forEach((x, idx) => { if (!exists[idx]) missing.add(x.n.path); });
    }
    return missing;
  }

  reactivate(key) {
    const entry = this.folderMap()[key];
    if (!entry) throw new Error('Pasta não encontrada.');
    if (entry.apagado) throw new Error('Esse canal foi apagado no Telegram.');
    if (this.index.get(entry.path) && this.entryFor(entry.path) !== entry) {
      throw new Error(`Já existe outra pasta ${entry.path}. Renomeie ela primeiro.`);
    }
    entry.off = false;
    entry.lastId = 0;
    entry.at = Date.now();
    this.index.mkdirp(entry.path, true);
    this.index.changed();
    return entry;
  }

  list() {
    return Object.entries(this.folderMap())
      .map(([k, e]) => ({
        chave: k,
        path: e.path,
        title: e.title,
        off: !!e.off,
        apagado: !!e.apagado,
        arquivos: e.off ? 0 : this._countFilesUnder(k),
      }))
      .sort((a, b) => a.path.localeCompare(b.path, 'pt-BR'));
  }

  _countFilesUnder(dirKey) {
    let count = 0;
    const prefix = dirKey + '/';
    for (const node of this.index.nodes.values()) {
      if (node.type === 'file' && keyOf(node.path).startsWith(prefix)) count++;
    }
    return count;
  }

  mapa() { return this.folderMap(); }
  topo(p) { return this.topLevelFolder(p); }
  entrada(top) { return this.entryFor(top); }
  porCanal(id) { return this.findByChannel(id); }
  canalPara(p) { return this.channelForPath(p); }
  aoCriarPasta(p) { return this.onFolderCreated(p); }
  aoMover(from, to, isCopy) { return this.onMoved(from, to, isCopy); }
  antesDeApagar(p) { return this.beforeDelete(p); }
  processarPendentes() { return this.processPending(); }
  realocar(top, ref) { return this.relocateFolder(top, ref); }
  detectar() { return this.detectChannels(); }
  importar() { return this.importChannels(); }
  verificarApagados() { return this.verifyDeleted(); }
  reativar(key) { return this.reactivate(key); }
  lista() { return this.list(); }
}

module.exports = {
  FolderChannelSync,
  Pastas: FolderChannelSync,
  partTagKey,
  tag: partTagKey,
};
