'use strict';
// Coordinates multi-device 3-way index merging, Telegram chat sync, and folder-channel sync.
const fs = require('fs');
const path = require('path');
const brand = require('../brand');
const { keyOf, norm } = require('../index-store');
const { importarConversas, listarFaltantes, mesclarIndices } = require('../sync');

function validateFolderChannelName(name) {
  const clean = String(name || '').trim().replace(/^[/\\]+|[/\\]+$/g, '');
  if (!clean || clean === '.' || clean === '..' || /[/\\]/.test(clean)) {
    throw new Error('Informe um nome válido para a pasta/canal.');
  }
  if (clean.toLowerCase() === 'telegram') {
    throw new Error('O nome "Telegram" é reservado pelo sistema.');
  }
  return clean;
}

class IndexSyncCoordinator {
  constructor(deps) {
    this.deps = deps;
    this.syncPromise = null;
    this.syncProgress = null;
    this.lastCheckAt = null;
    this.missingMedia = null;
  }

  baseIndexPath() {
    return path.join(this.deps.dataDir, brand.baseIndexFileName);
  }

  readBase() {
    try {
      return JSON.parse(fs.readFileSync(this.baseIndexPath(), 'utf8'));
    } catch {
      return null;
    }
  }

  writeBase(json) {
    try {
      fs.writeFileSync(this.baseIndexPath(), JSON.stringify(json));
    } catch {}
  }

  applyRemote(remote) {
    const { index } = this.deps;
    const cfg = this.deps.getConfig();
    const { json, igualAoRemoto } = mesclarIndices(this.readBase(), index.toJSON(), remote.data);
    const beforeCount = index.stats().files;
    index.fromJSON(json);
    index.saveNow();
    this.writeBase(remote.data);
    cfg.lastBackupMsgId = remote.msgId;
    if (index.meta.vault) cfg.vault = index.meta.vault;
    this.deps.saveConfig(cfg);
    if (!igualAoRemoto) index.changed();
    const delta = index.stats().files - beforeCount;
    this.deps.log(`Mudanças de outro computador aplicadas (${delta >= 0 ? '+' : ''}${delta} arquivos).`);
    this.deps.emit();
  }

  fetchChanges() {
    return this.deps.serial(async () => {
      const tg = this.deps.getTg();
      if (!tg || !tg.peer) return false;
      const cfg = this.deps.getConfig();
      const remote = await tg.findLatestIndex(cfg.lastBackupMsgId, this.deps.getMasterKey());
      this.lastCheckAt = Date.now();
      if (!remote || remote.igual) { this.deps.emit(); return false; }
      if (remote.locked) {
        this.deps.setRemoteLockedIndex(remote);
        this.deps.emit();
        return false;
      }
      this.applyRemote(remote);
      return true;
    });
  }

  syncInfo() {
    const sy = this.deps.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    const cfg = this.deps.getConfig();
    return {
      rodando: !!this.syncPromise,
      progresso: this.syncProgress || null,
      ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length,
      auto: cfg.syncAuto !== false,
      ultimaBusca: this.lastCheckAt || null,
      pastas: this.deps.pastas.lista(),
      pastasCanais: cfg.pastasCanais === true,
      faltantesSync: this.missingMedia || null,
    };
  }

  async listMissingSync({ maxPorConversa = 200 } = {}) {
    const tg = this.deps.getTg();
    if (!tg) throw new Error('Conecte ao Telegram primeiro.');
    const chats = Object.values(this.deps.index.meta.sync?.chats || {}).filter((c) => c.on);
    const list = [...chats];
    if (this.deps.getConfig().pastasCanais === true) {
      for (const entry of Object.values(this.deps.index.meta.pastas || {})) {
        if (entry && !entry.off && entry.ref) {
          list.push({ key: `pasta:${entry.path}`, title: entry.title || entry.path, ref: entry.ref, lastId: entry.lastId || 0 });
        }
      }
    }
    const res = await listarFaltantes(tg, this.deps.index, list, { maxPorConversa });
    this.missingMedia = res;
    this.deps.emit();
    return res;
  }

  async listDialogs() {
    const tg = this.deps.getTg();
    if (!tg) throw new Error('Conecte ao Telegram primeiro.');
    const folderIds = new Set(Object.values(this.deps.index.meta.pastas || {}).map((e) => String(e.ref.id)));
    const list = (await tg.listarConversas()).filter((c) => !(c.ref.type === 'channel' && folderIds.has(String(c.ref.id))));
    const saved = this.deps.index.meta.sync?.chats;
    for (const c of list) {
      const s = saved?.[c.key];
      c.on = s ? !!s.on : (!saved && (c.kind === 'salvas' || c.criador));
      c.jaSincronizada = !!(s && s.lastId);
    }
    return list;
  }

  saveSync({ conversas, auto }) {
    const meta = this.deps.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    if (auto !== undefined) {
      const cfg = this.deps.getConfig();
      cfg.syncAuto = !!auto;
      this.deps.saveConfig(cfg);
    }
    this.deps.index.changed();
    return this.syncInfo();
  }

  async _executeSync() {
    await this.fetchChanges().catch((e) => this.deps.log('Não consegui buscar mudanças:', e.message));
    if (this.deps.getConfig().pastasCanais === true) {
      await this.runFolderCycle(true).catch((e) => this.deps.log('Pastas:', e.errorMessage || e.message));
    }
    const chats = Object.values(this.deps.index.meta.sync?.chats || {}).filter((c) => c.on);
    if (!chats.length) {
      this.deps.index.meta.sync = this.deps.index.meta.sync || {};
      this.deps.index.meta.sync.ultimo = Date.now();
      this.deps.index.changed();
      return 0;
    }
    this.deps.log(`Sincronizando ${chats.length} conversa(s)...`);
    this.deps.emit();
    const count = await importarConversas(this.deps.getTg(), this.deps.index, chats, {
      log: this.deps.log,
      progresso: (pr) => { this.syncProgress = pr; this.deps.emit(); },
      cancelado: () => this.deps.isStopping(),
    });
    this.deps.index.meta.sync.ultimo = Date.now();
    this.missingMedia = null;
    this.deps.index.changed();
    this.deps.log(`Sincronização concluída: ${count} arquivo(s) novo(s) na unidade (pasta Telegram).`);
    return count;
  }

  syncNow() {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this._executeSync()
      .catch((e) => {
        this.deps.log('Falha na sincronização:', e.errorMessage || e.message);
        throw e;
      })
      .finally(() => {
        this.syncPromise = null;
        this.syncProgress = null;
        this.deps.emit();
      });
    return this.syncPromise;
  }

  runFolderCycle(complete) {
    if (this.deps.getConfig().pastasCanais !== true) return Promise.resolve();
    return this.deps.serial(async () => {
      const tg = this.deps.getTg();
      if (!tg || !tg.peer) return;
      const meta = this.deps.index.meta;
      if (!meta.pastasMigradas) {
        this._markTopFoldersForMigration();
        meta.pastasMigradas = true;
        this.deps.index.changed();
      }
      await this.deps.pastas.processarPendentes();
      await this.deps.pastas.detectar();
      await this.deps.pastas.importar();
      if (complete) await this.deps.pastas.verificarApagados();
      this.deps.emit();
    });
  }

  _markTopFoldersForMigration() {
    for (const node of this.deps.index.list('/')) {
      if (node.type !== 'dir') continue;
      const top = this.deps.pastas.topo(node.path);
      if (top) (this.deps.pastas.pending || this.deps.pastas.pendentes).add(top);
    }
  }

  reactivateFolder(key) {
    const entry = this.deps.pastas.reativar(key);
    this.deps.log(`Pasta ${entry.path} de volta na unidade (canal "${entry.title}").`);
    if (this.deps.getConfig().pastasCanais === true) this.runFolderCycle(false).catch(() => {});
    return this.syncInfo();
  }

  async createFolderChannel(name) {
    const tg = this.deps.getTg();
    if (!tg || !tg.peer) throw new Error('Conecte ao Telegram antes de criar um canal de pasta.');
    const clean = validateFolderChannelName(name);
    const top = norm(`/${clean}`);
    const k = keyOf(top);
    const existing = this.deps.pastas.entrada(top);
    if (existing && !existing.off) throw new Error(`A pasta ${top} já possui um canal privado mapeado.`);
    if (!this.deps.index.get(top)) this.deps.index.mkdirp(top);
    const ref = await tg.criarCanal(clean);
    this.deps.pastas.mapa()[k] = { path: top, title: clean, ref, lastId: 0, at: Date.now() };
    this.deps.index.changed();
    this.deps.audit('FOLDER_CHANNEL_CREATE', `Canal privado "${clean}" criado para ${top}`, { path: top, channelId: ref.id });
    this.deps.log(`Canal privado "${clean}" criado e mapeado em ${top}.`);
    this.deps.emit();
    return { path: top, title: clean, ref, sync: this.syncInfo() };
  }

  async deleteOrphans(parts) {
    const server = this.deps.getServer();
    if (server && parts && parts.length) await server._deleteOrphans(parts);
  }
}

module.exports = { IndexSyncCoordinator };
