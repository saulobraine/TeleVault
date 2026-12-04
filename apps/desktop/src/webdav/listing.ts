// PROPFIND/PROPPATCH: directory listing metadata and property updates.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IndexNode } from '../index-store';
import { readBody } from './body';
import { buildPropXml, encodeHref, escapeXml, extractProppatchNames } from './xml';
import type { DavRequest, DriveContext } from './types';

function notifyListingHook(ctx: DriveContext, children: IndexNode[]): void {
  if (!ctx.hooks.onList) return;
  try {
    ctx.hooks.onList(children.filter((c) => c.type === 'file'));
  } catch {}
}

export async function handlePropfind(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  await readBody(req);
  const node = ctx.index.get(reqPath);
  if (!node) { res.writeHead(404); res.end(); return; }
  const depth = req.headers.depth === '0' ? 0 : 1;
  const prefix = (req as DavRequest)._urlPrefix || '';
  const usedBytes = node.path === '/' ? ctx.index.stats().bytes : 0;
  let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
  xml += buildPropXml(node, prefix, usedBytes);
  if (depth > 0 && node.type === 'dir') {
    const children = ctx.index.list(reqPath);
    for (const child of children) xml += buildPropXml(child, prefix, usedBytes);
    notifyListingHook(ctx, children);
  }
  xml += '</D:multistatus>';
  res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
  res.end(xml);
}

export async function handleProppatch(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  const body = await readBody(req);
  const node = ctx.index.get(reqPath);
  if (!node) { res.writeHead(404); res.end(); return; }
  const prefix = (req as DavRequest)._urlPrefix || '';
  const fullPath = prefix ? (node.path === '/' ? `${prefix}/` : `${prefix}${node.path}`) : node.path;
  const props = extractProppatchNames(body)
    .map((name) => `<Z:${name} xmlns:Z="urn:schemas-microsoft-com:"/>`)
    .join('');
  res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
  res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escapeXml(encodeHref(fullPath, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
}