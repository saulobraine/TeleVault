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
  for (const node of index.allNodes()) {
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
  // Sem limite por padrao: a verificacao deve incluir todos os arquivos ausentes.
  // Um limite so e aplicado quando solicitado explicitamente.
  const requestedLimit = Number(options.maxPorConversa);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.floor(requestedLimit)
    : Number.POSITIVE_INFINITY;
  const items: MissingItem[] = [];
  let totalBytes = 0;
  for (const chat of chats || []) {
    if (!chat || !chat.ref) continue;
    totalBytes += await scanMissingInChat(tg, chat, known, limit, items);
  }
  return { totalFaltantes: items.length, totalBytes, itens: items, checkedAt: Date.now() };
}

// Compatibility aliases
export const importarConversas = importChats;
export const listarFaltantes = listMissingMedia;
export const categoria = classifyCategory;
export { chatRefKey, partKey as chaveDaParte };