// DELETE / MKCOL / MOVE / COPY / LOCK / UNLOCK handlers.
import crypto = require('node:crypto');
import path = require('node:path');
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parentOf, partTag } from '../index-store';
import type { IndexPart } from '../index-store';
import { readBody } from './body';
import { deleteOrphanParts } from './orphans';
import { OrphanDeleteJournal } from './orphan-journal';
import { rawPathname, stripTokenPrefix } from './paths';
import type { DriveContext, ErrorLike } from './types';

function mutationJournalFor(ctx: DriveContext): OrphanDeleteJournal {
  return new OrphanDeleteJournal(ctx.checkpointDir || path.join(ctx.tmpDir, 'checkpoints'), ctx.log);
}

// Same intent-to-delete discipline as PUT: journal first, delete second,
// discard what actually went away. A crash or delete failure between the
// index removal and the Telegram delete then leaves a witness the boot
// sweep can reap, instead of leaking the parts silently.
async function deleteRemovedPartsJournaled(ctx: DriveContext, removed: readonly IndexPart[]): Promise<void> {
  if (!removed.length) return;
  const journal = mutationJournalFor(ctx);
  let journaled = false;
  try {
    await journal.record(removed);
    journaled = true;
  } catch (err) {
    ctx.log('Não consegui jornalizar partes removidas:', (err as ErrorLike).message);
  }
  const failedParts = await deleteOrphanParts(ctx.storage!, ctx.index, ctx.log, [...removed]);
  if (!journaled) return;
  try {
    const failedTags = new Set(failedParts.map((part) => partTag(part)));
    await journal.discard(removed.filter((part) => !failedTags.has(partTag(part))));
  } catch (err) {
    ctx.log('Não consegui atualizar o journal de órfãos:', (err as ErrorLike).message);
  }
}

export async function handleDelete(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  if (!ctx.storage) {
    res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Telegram ainda conectando');
    return;
  }
  const existedBefore = Boolean(ctx.index.get(reqPath));
  const keep = ctx.hooks.beforeDelete ? ctx.hooks.beforeDelete(reqPath) : false;
  const removed = ctx.index.remove(reqPath);
  if (!keep) await deleteRemovedPartsJournaled(ctx, removed);
  const rev = typeof ctx.index.revision === 'function' ? ctx.index.revision() : '?';
  ctx.log(`WebDAV DELETE concluído: ${reqPath} removido=${existedBefore ? 1 : 0} partes=${removed.length} keep=${Boolean(keep)} rev=${rev}`);
  res.writeHead(204);
  res.end();
}

export async function handleMkcol(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  await readBody(req);
  if (ctx.index.get(reqPath)) { res.writeHead(405); res.end(); return; }
  const parent = ctx.index.get(parentOf(reqPath));
  if (!parent) { res.writeHead(409); res.end(); return; }
  ctx.index.mkdir(reqPath);
  if (ctx.hooks.onFolderCreated) ctx.hooks.onFolderCreated(reqPath);
  res.writeHead(201);
  res.end();
}

export async function handleMoveCopy(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  if (!ctx.storage) {
    res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Telegram ainda conectando');
    return;
  }
  const destHeader = req.headers.destination;
  if (!destHeader) { res.writeHead(400); res.end('Sem Destination'); return; }
  let dest: string;
  try {
    dest = stripTokenPrefix(ctx.token, rawPathname(destHeader)).path;
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  const overwrite = ((req.headers.overwrite as string) || 'T').toUpperCase() !== 'F';
  const existed = !!ctx.index.get(dest);
  const removed = req.method === 'MOVE' ? ctx.index.move(reqPath, dest, overwrite) : ctx.index.copy(reqPath, dest, overwrite);
  await deleteRemovedPartsJournaled(ctx, removed);
  if (ctx.hooks.onMoved) ctx.hooks.onMoved(reqPath, dest, req.method === 'COPY');
  res.writeHead(existed ? 204 : 201);
  res.end();
}

export async function handleLock(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  await readBody(req);
  const token = `opaquelocktoken:${crypto.randomUUID()}`;
  if (!ctx.index.get(reqPath)) {
    const parent = ctx.index.get(parentOf(reqPath));
    if (parent && parent.type === 'dir') ctx.index.putFile(reqPath, { size: 0, parts: [] });
  }
  res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
  res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
}