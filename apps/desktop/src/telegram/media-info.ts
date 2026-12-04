'use strict';
// Media metadata extraction and PE (Windows executable) icon region scanning.
import { Api } from 'telegram';
import type { ExtractedMediaInfo, PeIconRegion, TgDocAttribute, TgDocument, TgMessage, TgPhoto } from './protocol';
import { EXT_BY_MIME } from './protocol';

function findSectionFileOffset(
  buf: Buffer,
  sectionsOffset: number,
  sectionCount: number,
  rva: number,
  size: number
): PeIconRegion | null {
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
export function findPeIconRegion(buf: Buffer | null | undefined): PeIconRegion | null {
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

export function selectLargestPhoto(photo: TgPhoto): { type: string; size: number } {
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

export function formatMessageDate(msg: TgMessage): string {
  const d = new Date((msg.date || 0) * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function extractPhotoInfo(msg: TgMessage, photo: TgPhoto | null | undefined): ExtractedMediaInfo | null {
  if (!photo || !photo.sizes) return null;
  const best = selectLargestPhoto(photo);
  if (!best.size) return null;
  return { name: `foto_${formatMessageDate(msg)}_${msg.id}.jpg`, size: best.size, mime: 'image/jpeg', thumb: best.type };
}

function resolveDocumentName(doc: TgDocument, msg: TgMessage, mime: string): string {
  const findAttr = (cls: new (...args: never[]) => unknown): TgDocAttribute | undefined =>
    doc.attributes!.find((a) => a instanceof cls);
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

export function extractMediaInfo(msg: TgMessage): ExtractedMediaInfo | null {
  const media = msg.media;
  if (!media) return null;
  if (media.photo) return extractPhotoInfo(msg, media.photo);
  const doc = media.document;
  if (!doc || !doc.attributes) return null;
  const findAttr = (cls: new (...args: never[]) => unknown): TgDocAttribute | undefined =>
    doc.attributes!.find((a) => a instanceof cls);
  if (findAttr(Api.DocumentAttributeSticker) || findAttr(Api.DocumentAttributeAnimated)) return null;
  const audio = findAttr(Api.DocumentAttributeAudio);
  if (audio && audio.voice) return null;
  const video = findAttr(Api.DocumentAttributeVideo);
  if (video && video.roundMessage) return null;
  const mime = doc.mimeType || '';
  return { name: resolveDocumentName(doc, msg, mime), size: Number(doc.size), mime };
}