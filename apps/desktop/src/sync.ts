'use strict';
// Synchronization helpers:
// 1) Imports existing Telegram media into /Telegram/<chat>/<category> without re-uploading.
// 2) Performs 3-way index merge (base, local, remote) across devices.
import path = require('path');
import { keyOf, normalizePath as norm } from './index-store';
import brand = require('./brand');
import type { IndexStore, IndexNode, IndexPart, ChatRef, IndexMeta, FolderChannelEntry, SyncChatEntry as IndexSyncChatEntry } from './index-store';
import type { TelegramStorage, TgMessage, ExtractedMediaInfo } from './telegram';

export const ROOT_SYNC_FOLDER = '/Telegram';

const CATEGORY_RULES: [string, RegExp][] = [
  ['Fotos', /^(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|svg|ico|raw|cr2|nef|dng|psd)$/],
  ['Vídeos', /^(mp4|mkv|avi|mov|wmv|flv|webm|m4v|3gp|ts|mts|m2ts|mpe?g|vob)$/],
  ['Músicas', /^(mp3|wav|flac|aac|ogg|oga|opus|m4a|wma|aiff?|mid|midi)$/],
  ['Documentos', /^(pdf|docx?|xlsx?|xlsm|pptx?|txt|rtf|odt|ods|odp|csv|epub|mobi|azw3?|md|json|xml|html?|srt|ass)$/],
  ['Programas', /^(exe|msi|msix|appx|apk|apks|xapk|apkm|aab|dmg|pkg|deb|rpm|appimage|bat|cmd|ps1|jar|sh|reg)$/],
  ['Compactados', /^(zip|rar|7z|tar|gz|tgz|bz2|xz|zst|iso|img|cab)$/],
];

const MIME_CATEGORIES: [string, RegExp][] = [
  ['Fotos', /^image\//],
  ['Vídeos', /^video\//],
  ['Músicas', /^audio\//],
  ['Documentos', /pdf|msword|officedocument|text\//],
  ['Programas', /android\.package|msdownload|x-msi/],
  ['Compactados', /zip|rar|7z|compressed|tar/],
];

export function classifyCategory(name: string | null | undefined, mime: string | null | undefined): string {
  const ext = path.extname(String(name || '')).slice(1).toLowerCase();
  for (const [categoryName, regex] of CATEGORY_RULES) {
    if (regex.test(ext)) return categoryName;
  }
  const mimeStr = String(mime || '');
  for (const [categoryName, regex] of MIME_CATEGORIES) {
    if (regex.test(mimeStr)) return categoryName;
  }
  return 'Outros';
}

export function sanitizeFileName(raw: unknown, fallback?: string): string {
  let clean = String(raw || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(clean)) clean = '_' + clean;
  if (!clean) clean = fallback || 'sem nome';
  if (clean.length <= 150) return clean;
  const ext = path.extname(clean).slice(0, 12);
  return clean.slice(0, 150 - ext.length) + ext;
}

function chatRefKey(ref: ChatRef): string {
  if (ref.type === 'self') return 'self';
  const prefixMap: Record<string, string> = { channel: 'c', chat: 'g' };
  const prefix = prefixMap[ref.type] || 'u';
  return `${prefix}${ref.id}`;
}

export function partKey(part: IndexPart): string | null {
  return part.chat ? `${chatRefKey(part.chat)}:${part.msgId}` : null;
}

function findAvailablePath(index: IndexStore, targetPath: string): string {
  if (!index.get(targetPath)) return targetPath;
  const ext = path.posix.extname(targetPath);
  const base = targetPath.slice(0, targetPath.length - ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!index.get(candidate)) return candidate;
  }
}

function collectKnownPartKeys(index: IndexStore): Set<string> {
  const known = new Set<string>();
  for (const node of index.nodes.values()) {
    if (node.type !== 'file') continue;
    for (const part of node.parts || []) {
      const k = partKey(part);
      if (k) known.add(k);
    }
  }
  return known;
}

interface ImportChatOptions {
  log?: (...args: unknown[]) => void;
  progresso?: (info: { conversa: string; novos: number; vistos: number }) => void;
  cancelado?: () => boolean;
}

interface SyncChatEntry {
  ref?: ChatRef | undefined;
  title: string;
  lastId?: number;
  key?: string;
  kind?: string;
  on?: boolean;
  criador?: boolean;
  admin?: boolean;
  privado?: boolean;
  at?: number;
  sinc?: number;
}

async function importSingleChat(
  tg: TelegramStorage,
  index: IndexStore,
  chat: SyncChatEntry,
  known: Set<string>,
  options: ImportChatOptions = {},
): Promise<number> {
  const { log, progresso, cancelado } = options;
  const ref = chat.ref;
  if (!ref) return 0;
  const baseFolder = `${ROOT_SYNC_FOLDER}/${sanitizeFileName(chat.title, 'Conversa')}`;
  const ck = chatRefKey(ref);
  let maxId = chat.lastId || 0;
  let importedCount = 0;
  let seenCount = 0;
  if (progresso) progresso({ conversa: chat.title, novos: 0, vistos: 0 });
  for await (const { msg, info } of tg.scanMedia(ref, chat.lastId || 0)) {
    if (cancelado && cancelado()) break;
    seenCount++;
    maxId = Math.max(maxId, msg.id);
    if (!info || known.has(`${ck}:${msg.id}`)) continue;
    const dir = `${baseFolder}/${classifyCategory(info.name, info.mime)}`;
    index.mkdirp(dir, true);
    const dest = findAvailablePath(index, `${dir}/${sanitizeFileName(info.name, `arquivo_${msg.id}`)}`);
    const part: IndexPart = { msgId: msg.id, size: info.size, chat: ref };
    if (info.thumb) part.thumb = info.thumb;
    index.putFile(dest, { size: info.size, parts: [part], mtime: (msg.date || 0) * 1000 || Date.now() });
    known.add(`${ck}:${msg.id}`);
    importedCount++;
    if (progresso && importedCount % 10 === 0) progresso({ conversa: chat.title, novos: importedCount, vistos: seenCount });
  }
  chat.lastId = maxId;
  chat.sinc = Date.now();
  index.changed();
  if (log) log(`Sincronização: ${chat.title} -> ${importedCount} arquivo(s) novo(s).`);
  return importedCount;
}

export async function importChats(
  tg: TelegramStorage,
  index: IndexStore,
  chats: SyncChatEntry[],
  options: ImportChatOptions = {},
): Promise<number> {
  const known = collectKnownPartKeys(index);
  let total = 0;
  for (const chat of chats) {
    if (options.cancelado && options.cancelado()) break;
    total += await importSingleChat(tg, index, chat, known, options);
  }
  return total;
}

interface ScanMissingOptions {
  maxPorConversa?: number;
}

interface MissingItem {
  id: string;
  msgId: number;
  peerKey: string;
  conversa: string;
  title: string;
  name: string;
  category: string;
  size: number;
  date: number | null;
}

async function scanMissingInChat(
  tg: TelegramStorage,
  chat: SyncChatEntry,
  known: Set<string>,
  limit: number,
  items: MissingItem[],
): Promise<number> {
  const ref = chat.ref;
  if (!ref) return 0;
  const ck = chatRefKey(ref);
  let count = 0;
  let bytes = 0;
  for await (const { msg, info } of tg.scanMedia(ref, chat.lastId || 0)) {
    if (!info) continue;
    const key = `${ck}:${msg.id}`;
    if (known.has(key)) continue;
    known.add(key);
    const size = Number(info.size) || 0;
    bytes += size;
    items.push({
      id: key,
      msgId: msg.id,
      peerKey: ck,
      conversa: chat.key || ck,
      title: chat.title || 'Conversa',
      name: sanitizeFileName(info.name, `arquivo_${msg.id}`),
      category: classifyCategory(info.name, info.mime),
      size,
      date: (msg.date || 0) * 1000 || null,
    });
    if (++count >= limit) break;
  }
  return bytes;
}

export async function listMissingMedia(
  tg: TelegramStorage,
  index: IndexStore,
  chats: SyncChatEntry[],
  options: ScanMissingOptions = {},
): Promise<{ totalFaltantes: number; totalBytes: number; itens: MissingItem[]; checkedAt: number }> {
  const known = collectKnownPartKeys(index);
  const limit = Math.max(1, Number(options.maxPorConversa) || 200);
  const items: MissingItem[] = [];
  let totalBytes = 0;
  for (const chat of chats || []) {
    if (!chat || !chat.ref) continue;
    totalBytes += await scanMissingInChat(tg, chat, known, limit, items);
  }
  return { totalFaltantes: items.length, totalBytes, itens: items, checkedAt: Date.now() };
}

function nodeSignature(node: IndexNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'dir') return 'd';
  return JSON.stringify([node.size, node.parts, node.mtime, node.fileId || null, node.wrappedKey || null]);
}

function pickNewerVault(localVault: IndexMeta['vault'] | null | undefined, remoteVault: IndexMeta['vault'] | null | undefined): IndexMeta['vault'] | null {
  if (!localVault) return remoteVault ?? null;
  if (!remoteVault) return localVault;
  return (localVault.updatedAt || 0) >= (remoteVault.updatedAt || 0) ? localVault : remoteVault;
}

function mergeChatEntries(
  baseChats: Record<string, IndexSyncChatEntry>,
  localChats: Record<string, IndexSyncChatEntry>,
  remoteChats: Record<string, IndexSyncChatEntry>,
): Record<string, IndexSyncChatEntry> {
  const merged: Record<string, IndexSyncChatEntry> = {};
  for (const k of new Set([...Object.keys(localChats), ...Object.keys(remoteChats)])) {
    const l = localChats[k];
    const r = remoteChats[k];
    const chosen = !l ? r : !r ? l : (l.at || 0) >= (r.at || 0) ? l : r;
    merged[k] = { ...chosen, lastId: Math.max(l?.lastId || 0, r?.lastId || 0, baseChats[k]?.lastId || 0) };
  }
  return merged;
}

type FolderChannelMap = Record<string, FolderChannelEntry>;

function mergeFolderChannels(
  base: IndexMeta | null | undefined,
  local: IndexMeta | null | undefined,
  remote: IndexMeta | null | undefined,
): FolderChannelMap {
  const byChannelId = new Map<string, FolderChannelEntry>();
  for (const side of [base?.pastas, remote?.pastas, local?.pastas]) {
    collectChannelSide(side, byChannelId);
  }
  const activeIds = new Set<string>(
    [...Object.values(local?.pastas || {}), ...Object.values(remote?.pastas || {})]
      .filter((e): e is FolderChannelEntry => !!e && !!e.ref)
      .map((e) => String(e.ref.id)),
  );
  const result: FolderChannelMap = {};
  for (const id of activeIds) {
    const entry = byChannelId.get(id);
    if (entry) result[keyOf(entry.path)] = entry;
  }
  return result;
}

function collectChannelSide(side: FolderChannelMap | null | undefined, byChannelId: Map<string, FolderChannelEntry>): void {
  for (const entry of Object.values(side || {})) {
    if (!entry || !entry.ref) continue;
    const id = String(entry.ref.id);
    const current = byChannelId.get(id);
    const lastId = Math.max(current?.lastId || 0, entry.lastId || 0);
    const newer = !current || (entry.at || 0) >= (current.at || 0) ? entry : current;
    byChannelId.set(id, { ...newer, lastId });
  }
}

function mergeMeta(
  base: IndexMeta | null | undefined,
  local: IndexMeta | null | undefined,
  remote: IndexMeta | null | undefined,
): IndexMeta {
  const out: IndexMeta = { ...(remote || {}), ...(local || {}) };
  if (local?.vault || remote?.vault) out.vault = pickNewerVault(local?.vault, remote?.vault);
  const chats = mergeChatEntries(base?.sync?.chats || {}, local?.sync?.chats || {}, remote?.sync?.chats || {});
  out.sync = { ...(remote?.sync || {}), ...(local?.sync || {}), chats };
  out.pastas = mergeFolderChannels(base, local, remote);
  return out;
}

function resolveThreeWayNode(
  b: IndexNode | null | undefined,
  l: IndexNode | null | undefined,
  r: IndexNode | null | undefined,
): IndexNode | null {
  const sb = nodeSignature(b);
  const sl = nodeSignature(l);
  const sr = nodeSignature(r);
  if (l && r) {
    if (sl === sr) return l;
    if (sl === sb) return r;
    if (sr === sb) return l;
    return (r.mtime || 0) > (l.mtime || 0) ? r : l;
  }
  if (l) return b && sl === sb ? null : l;
  return b && sr === sb ? null : (r ?? null);
}

function isMergeEqualToRemote(
  nodes: IndexNode[],
  meta: IndexMeta,
  remoteMap: Map<string, IndexNode>,
  remoteMeta: IndexMeta | null | undefined,
): boolean {
  if (nodes.length !== remoteMap.size) return false;
  if (!nodes.every((n) => nodeSignature(remoteMap.get(keyOf(n.path))) === nodeSignature(n))) return false;
  return (
    JSON.stringify(meta.sync?.chats || {}) === JSON.stringify(remoteMeta?.sync?.chats || {})
    && JSON.stringify(meta.pastas || {}) === JSON.stringify(remoteMeta?.pastas || {})
    && JSON.stringify(meta.vault || null) === JSON.stringify(remoteMeta?.vault || null)
  );
}

interface MergeResult {
  json: {
    app: string;
    version: number;
    rev: number;
    nodes: IndexNode[];
    meta: IndexMeta;
  };
  igualAoRemoto: boolean;
  /** Compatibility alias for {@link igualAoRemoto}. */
  sameAsRemote: boolean;
}

export function mergeIndices(
  base: { nodes?: IndexNode[]; meta?: IndexMeta; rev?: number } | null | undefined,
  local: { nodes?: IndexNode[]; meta?: IndexMeta; rev?: number } | null | undefined,
  remote: { nodes?: IndexNode[]; meta?: IndexMeta; rev?: number } | null | undefined,
): MergeResult {
  const toMap = (j: typeof base): Map<string, IndexNode> =>
    new Map((j?.nodes || []).filter((n) => n.path !== '/').map((n) => [keyOf(n.path), n]));
  const B = toMap(base);
  const L = toMap(local);
  const R = toMap(remote);
  const merged = new Map<string, IndexNode>();
  for (const k of new Set([...L.keys(), ...R.keys()])) {
    const picked = resolveThreeWayNode(B.get(k), L.get(k), R.get(k));
    if (picked) merged.set(k, picked);
  }
  const meta = mergeMeta(base?.meta, local?.meta, remote?.meta);
  const nodes = [...merged.values()];
  const equalToRemote = isMergeEqualToRemote(nodes, meta, R, remote?.meta);
  const rev = Math.max(local?.rev || 0, remote?.rev || 0) + (equalToRemote ? 0 : 1);
  return {
    json: { app: brand.appSlug, version: 1, rev, nodes, meta },
    igualAoRemoto: equalToRemote,
    sameAsRemote: equalToRemote,
  };
}

// Compatibility aliases
export const importarConversas = importChats;
export const listarFaltantes = listMissingMedia;
export const mesclarIndices = mergeIndices;
export const categoria = classifyCategory;
export const nomeSeguro = sanitizeFileName;
export { chatRefKey, partKey as chaveDaParte };
export const PASTA_RAIZ = ROOT_SYNC_FOLDER;