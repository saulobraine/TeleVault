// Old parts replaced by a committed PUT: journaled here until the index
// publication is confirmed, then deleted against the live index.
// Telegram tem CAS de índice: apagar as mensagens da versão anterior antes de
// o índice novo chegar ao canal deixa o índice remoto apontando para mensagens
// inexistentes se o app cair nessa janela (Watchtower A2). O journal de
// pendência é um arquivo separado de propósito: a varredura de boot
// (sweepOrphanDeletes) lê só o journal comum e não pode apagar estas partes.
import path = require('node:path');
import { partTag } from '../index-store';
import type { IndexPart } from '../index-store';
import { OrphanDeleteJournal } from './orphan-journal';
import { deleteOrphanParts } from './orphans';
import type { DriveContext, ErrorLike } from './types';

/** Journal of parts awaiting a confirmed index publication (never swept at boot). */
export const PENDING_DELETE_JOURNAL_FILE = 'orphan-deletes-pending.json';

function journalDirFor(ctx: DriveContext): string {
  return ctx.checkpointDir || path.join(ctx.tmpDir, 'checkpoints');
}

export function pendingDeleteJournal(ctx: DriveContext): OrphanDeleteJournal {
  return new OrphanDeleteJournal(journalDirFor(ctx), ctx.log, { fileName: PENDING_DELETE_JOURNAL_FILE });
}

/** Records replaced parts as pending publication. False means the caller must keep them queued. */
export async function journalPendingDeletes(
  ctx: DriveContext,
  parts: readonly IndexPart[],
  origin: string,
): Promise<boolean> {
  if (!parts.length) return true;
  try {
    await pendingDeleteJournal(ctx).record(parts);
    return true;
  } catch (err) {
    ctx.log(`Não consegui jornalizar partes órfãs (${origin}):`, (err as ErrorLike).message);
    return false;
  }
}

/**
 * Tags of parts awaiting a confirmed publication: the boot sweep must never
 * delete them. Fail-closed: null means the pending journal could not be read
 * and the caller must NOT delete anything this cycle (a fail-open empty set
 * would let the sweep erase parts whose index entry has not been published).
 */
export async function pendingPublicationTags(ctx: DriveContext): Promise<Set<string> | null> {
  try {
    const pending = await pendingDeleteJournal(ctx).load();
    return new Set(pending.map((part) => partTag(part)));
  } catch {
    return null;
  }
}

/** Parts still referenced by the fresh index are never attempted (deleteOrphanParts skips them). */
function attemptableTags(index: DriveContext['index'], pending: readonly IndexPart[]): Set<string> {
  const used = index.usedTags();
  return new Set(
    pending
      .filter((part) => !(part.chat && !part.dono) && !used.has(partTag(part)))
      .map((part) => partTag(part)),
  );
}

function deletedParts(
  pending: readonly IndexPart[],
  attempted: Set<string>,
  failed: readonly IndexPart[],
): IndexPart[] {
  const failedTags = new Set(failed.map((part) => partTag(part)));
  return pending.filter((part) => attempted.has(partTag(part)) && !failedTags.has(partTag(part)));
}

/**
 * Deletes the parts journaled by committed PUTs. Only called after the index
 * reached the channel: failures (and parts still referenced by the live index)
 * stay in the journal for the next confirmation.
 */
export async function confirmPublishedIndexDeletes(ctx: DriveContext, origin: string): Promise<number> {
  const journal = pendingDeleteJournal(ctx);
  const pending = await journal.load();
  if (!pending.length) return 0;
  if (!ctx.storage || typeof ctx.storage.deleteMessages !== 'function') {
    ctx.log(`Partes antigas seguem retidas (storage indisponível, ${origin}): ${pending.length}`);
    return 0;
  }
  const attempted = attemptableTags(ctx.index, pending);
  const failed = (await deleteOrphanParts(ctx.storage, ctx.index, ctx.log, [...pending])) ?? [];
  const deleted = deletedParts(pending, attempted, failed);
  if (deleted.length) await journal.discard(deleted);
  return deleted.length;
}
