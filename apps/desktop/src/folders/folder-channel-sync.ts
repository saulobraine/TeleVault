'use strict';
// Folder-to-private-channel sync (opt-in via config.pastasCanais === true).
import { baseOf, keyOf, normalizePath } from '../index-store';
import type { ChatRef, FolderChannelEntry, IndexStore } from '../index-store';
import type { FolderEngine, FolderTg } from './types';
import { topLevelFolder } from './paths';
import { collectKnownPartTags, importSingleChannel } from './import';
import { verifyDeletedInChannel } from './verification';
import { discoverChannels } from './discovery';
import { forwardGroups, groupPartsOutsideChannel } from './relocation';

/** Folder-to-channel synchronizer. */
export class FolderChannelSync {
  engine: FolderEngine;
  pending: Set<string>;
  _creating: Map<string, Promise<FolderChannelEntry>>;
  _timer: ReturnType<typeof setTimeout> | null;

  constructor(engine: FolderEngine) {
    this.engine = engine;
    this.pending = new Set();
    this._creating = new Map();
    this._timer = null;
  }

  get enabled(): boolean { return !!(this.engine && this.engine.config && this.engine.config.pastasCanais === true); }
  get index(): IndexStore { return this.engine.index; }
  get tg(): FolderTg { return this.engine.tg!; }
  log(...args: unknown[]): void { this.engine.log(...args); }

  folderMap(): Record<string, FolderChannelEntry> {
    const meta = this.index.meta;
    if (!meta.pastas || typeof meta.pastas !== 'object') meta.pastas = {};
    return meta.pastas;
  }

  topLevelFolder(p: unknown): string | null {
    return topLevelFolder(p);
  }

  entryFor(top: string | null): FolderChannelEntry | null {
    return top ? this.folderMap()[keyOf(top)] || null : null;
  }

  findByChannel(id: unknown): FolderChannelEntry | null {
    return Object.values(this.folderMap()).find((e) => e.ref && String(e.ref.id) === String(id)) || null;
  }

  async channelForPath(p: unknown): Promise<ChatRef | null> {
    if (!this.enabled) return null;
    const top = this.topLevelFolder(p);
    if (!top || normalizePath(p) === top) return null;
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return null;
    const entry = this.entryFor(top);
    if (entry?.paused) return null;
    if (entry && !entry.off) return entry.ref;
    return (await this._createChannelEntry(top)).ref;
  }

  _createChannelEntry(top: string): Promise<FolderChannelEntry> {
    const k = keyOf(top);
    const existing = this._creating.get(k);
    if (existing) return existing;
    const promise = this._doCreateChannelEntry(k, top).finally(() => this._creating.delete(k));
    this._creating.set(k, promise);
    return promise;
  }

  async _doCreateChannelEntry(k: string, top: string): Promise<FolderChannelEntry> {
    const existing = this.folderMap()[k];
    if (existing && existing.off) {
      existing.off = false;
      existing.at = Date.now();
      existing.lastId = 0;
      this.index.changed();
      if (this.tg.ensureChannelNoAutoDelete) {
        await this.tg.ensureChannelNoAutoDelete(existing.ref);
      }
      this.log(`Pasta "${baseOf(top)}" ligada de novo ao canal "${existing.title}".`);
      return existing;
    }
    const title = baseOf(top);
    const ref = await this.tg.createChannel(title);
    const entry: FolderChannelEntry = { path: top, title, ref, lastId: 0, at: Date.now() };
    this.folderMap()[k] = entry;
    this.index.changed();
    this.log(`Canal privado "${title}" criado para a pasta ${top}.`);
    return entry;
  }

  onFolderCreated(p: unknown): void {
    if (!this.enabled) return;
    const top = this.topLevelFolder(p);
    if (!top) return;
    this.pending.add(top);
    this._schedule();
  }

  onMoved(from: unknown, to: unknown, isCopy: boolean): void {
    if (!this.enabled) return;
    const fromTop = this.topLevelFolder(from);
    const toTop = this.topLevelFolder(to);
    const entry = this.entryFor(fromTop);
    if (!isCopy && entry && normalizePath(from) === fromTop) {
      if (this._handleTopFolderMove(entry, fromTop!, to, toTop)) return;
    }
    if (!toTop) return;
    this.pending.add(toTop);
    this._schedule();
  }

  _handleTopFolderMove(entry: FolderChannelEntry, fromTop: string, to: unknown, toTop: string | null): boolean {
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

  _renameRemoteChannelIfActive(entry: FolderChannelEntry): void {
    if (entry.off) return;
    this.tg.renameChannel(entry.ref, entry.title)
      .then(() => this.log(`Canal renomeado para "${entry.title}".`))
      .catch((err: { errorMessage?: string; message?: string }) => this.log('Não consegui renomear o canal:', err.errorMessage || err.message));
  }

  beforeDelete(p: unknown): boolean {
    if (!this.enabled) return false;
    const top = this.topLevelFolder(p);
    const entry = this.entryFor(top);
    if (!entry || normalizePath(p) !== top || entry.off) return false;
    entry.off = true;
    entry.at = Date.now();
    this.index.changed();
    this.log(`Pasta "${baseOf(top!)}" tirada da unidade. O canal "${entry.title}" e os arquivos continuam no Telegram (dá para trazer de volta na aba Sincronizar).`);
    return true;
  }

  _schedule(): void {
    if (!this.enabled) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this.processPending().catch((err: { errorMessage?: string; message?: string }) => this.log('Pastas:', err.errorMessage || err.message)), 8000);
  }

  async processPending(): Promise<void> {
    if (!this.enabled) return;
    const list = [...this.pending];
    this.pending.clear();
    for (const top of list) {
      await this._processSinglePendingFolder(top);
    }
  }

  async _processSinglePendingFolder(top: string): Promise<void> {
    const node = this.index.get(top);
    if (!node || node.type !== 'dir') return;
    const entry = this.entryFor(top);
    if (entry?.paused) return;
    const ref = entry && !entry.off ? entry.ref : (await this._createChannelEntry(top)).ref;
    await this.relocateFolder(top, ref);
  }

  async relocateFolder(top: string, ref: ChatRef): Promise<void> {
    if (!this.enabled) return;
    const groups = groupPartsOutsideChannel(this, keyOf(top), ref);
    const moved = await forwardGroups(this, groups, ref);
    if (moved) this.log(`${moved} arquivo(s) guardado(s) no canal da pasta ${top}.`);
  }

  detectChannels(): Promise<void> {
    return discoverChannels(this);
  }

  async importChannels(): Promise<number> {
    if (!this.enabled) return 0;
    const known = collectKnownPartTags(this);
    let total = 0;
    for (const entry of Object.values(this.folderMap())) {
      if (entry.off) continue;
      total += await importSingleChannel(this, entry, known);
    }
    return total;
  }

  async verifyDeleted(): Promise<void> {
    if (!this.enabled) return;
    for (const entry of Object.values(this.folderMap())) {
      if (!entry.off) await verifyDeletedInChannel(this, entry);
    }
  }

  reactivate(key: string): FolderChannelEntry {
    const entry = this.folderMap()[key];
    if (!entry) throw new Error('Pasta não encontrada.');
    if (entry.apagado) throw new Error('Esse canal foi apagado no Telegram.');
    if (this.index.get(entry.path) && this.entryFor(entry.path) !== entry) {
      throw new Error(`Já existe outra pasta ${entry.path}. Renomeie ela primeiro.`);
    }
    const wasPaused = entry.paused === true;
    entry.off = false;
    entry.paused = false;
    if (!wasPaused) entry.lastId = 0;
    entry.at = Date.now();
    this.index.mkdirp(entry.path, true);
    this.index.changed();
    return entry;
  }

  pause(key: string): FolderChannelEntry {
    const entry = this.folderMap()[key];
    if (!entry) throw new Error('Pasta não encontrada.');
    if (entry.apagado) throw new Error('Esse canal foi apagado no Telegram.');
    entry.off = true;
    entry.paused = true;
    entry.at = Date.now();
    this.index.changed();
    return entry;
  }
  list(): Array<{ chave: string; path: string; title: string; off: boolean; apagado: boolean; arquivos: number; bytes: number }> {
    return Object.entries(this.folderMap())
      .map(([k, e]) => ({
        chave: k,
        path: e.path,
        title: e.title,
        off: !!e.off,
        apagado: !!e.apagado,
        arquivos: e.off ? 0 : this._countFilesUnder(k),
        // The drive card shows size per folder ("842 arquivos (28.4 GB)");
        // an off folder reports zero for both so the UI stays truthful.
        bytes: e.off ? 0 : this._bytesUnder(k),
      }))
      .sort((a, b) => a.path.localeCompare(b.path, 'pt-BR'));
  }

  _bytesUnder(dirKey: string): number {
    let bytes = 0;
    const prefix = dirKey + '/';
    for (const node of this.index.nodes.values()) {
      if (node.type === 'file' && keyOf(node.path).startsWith(prefix)) bytes += Number(node.size) || 0;
    }
    return bytes;
  }

  _countFilesUnder(dirKey: string): number {
    let count = 0;
    const prefix = dirKey + '/';
    for (const node of this.index.nodes.values()) {
      if (node.type === 'file' && keyOf(node.path).startsWith(prefix)) count++;
    }
    return count;
  }
}