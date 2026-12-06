// DAV XML generation helpers: escaping, hrefs, ETags and propstat blocks.
import path = require('node:path');
import brand = require('../brand');
import { baseOf } from '../index-store';
import type { IndexNode, IndexPart } from '../index-store';
import { FAKE_TOTAL_BYTES, MIME_BY_EXT, XML_ESCAPE_MAP } from './constants';

export function escapeXml(str: unknown): string {
  return String(str).replace(/[<>&'"]/g, (ch) => XML_ESCAPE_MAP[ch]);
}

export function encodeHref(nodePath: string, isDir: boolean): string {
  const encoded = nodePath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return isDir && !encoded.endsWith('/') ? `${encoded}/` : encoded;
}

export function formatPartTag(part: IndexPart): string | number {
  return part.chat ? `${part.chat.type[0]}${part.chat.id || ''}.${part.msgId}` : part.msgId;
}

export function formatEtag(node: IndexNode, size: number | undefined): string {
  return `"${(node.parts || []).map(formatPartTag).join('-')}-${size}"`;
}

function buildDirectoryProps(node: IndexNode, totalUsedBytes: number): string {
  let props = '<D:resourcetype><D:collection/></D:resourcetype>';
  if (node.path !== '/') return props;
  props += `<D:quota-used-bytes>${totalUsedBytes}</D:quota-used-bytes>`;
  props += `<D:quota-available-bytes>${FAKE_TOTAL_BYTES - totalUsedBytes}</D:quota-available-bytes>`;
  return props;
}

function buildFileProps(node: IndexNode): string {
  const ext = path.extname(node.path).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  return `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${mime}</D:getcontenttype><D:getetag>${formatEtag(node, node.size)}</D:getetag>`;
}

export function buildPropXml(node: IndexNode, prefix: string, totalUsedBytes: number): string {
  const isDir = node.type === 'dir';
  const mtime = new Date(node.mtime || Date.now()).toUTCString();
  const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
  const name = node.path === '/' ? brand.rootDisplayName : baseOf(node.path);
  const fullPath = prefix ? (node.path === '/' ? `${prefix}/` : `${prefix}${node.path}`) : node.path;
  const typeProps = isDir ? buildDirectoryProps(node, totalUsedBytes) : buildFileProps(node);
  const baseProps = `<D:displayname>${escapeXml(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>${typeProps}<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>`;
  return `<D:response><D:href>${escapeXml(encodeHref(fullPath, isDir))}</D:href><D:propstat><D:prop>${baseProps}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

export function extractProppatchNames(body: string): string[] {
  const ignored = new Set(['propertyupdate', 'set', 'prop', 'remove']);
  const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)]
    .map((m) => m[1])
    .filter((n) => !ignored.has(n));
  return [...new Set(names)];
}