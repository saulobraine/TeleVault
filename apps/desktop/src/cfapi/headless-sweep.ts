'use strict';
// Headless orphan-part journal + sweep extracted from sync-headless-runtime.ts.
// Behavior-preserving move: journal records replaced parts without deleting
// inline; sweep re-derives references from the freshest remote index.
import path = require('node:path');
import { IndexStore, partTag } from '../index-store';
import type { IndexJson, IndexPart } from '../index-store';
import { deleteOrphanParts } from '../webdav/orphans';
import { OrphanDeleteJournal } from '../webdav/orphan-journal';
import type { WebdavStorage } from '../webdav/types';
import type { HeadlessTelegram } from './sync-headless-runtime';

/**
 * Journals parts that a confirmed publication (or a definitive conflict) left
 * unreferenced, WITHOUT deleting them inline. Deleting against the publication
 * snapshot races a concurrent writer: Telegram has no server-side CAS on the
 * index, so a part live in a newer remote index could be erased. Orphans are
 * cheap and reversible; a wrong delete is not. The later sweep
 * ({@link sweepHeadlessOrphans}) re-derives the reference from the freshest
 * remote index at sweep time, which is safe by construction. Journal failures
 * are logged loudly and never change the publication outcome.
 */
export async function journalHeadlessOrphans(
  checkpointDir: string,
  candidates: readonly IndexPart[],
  log: (...args: unknown[]) => void,
): Promise<void> {
  if (!candidates.length) return;
  try {
    await new OrphanDeleteJournal(checkpointDir, log).record(candidates);
  } catch (err) {
    log('headless: NÃO consegui jornalizar partes órfãs; retenção registrada para sweep posterior:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Sweeps journaled orphan parts against a FRESH remote reference: deletes only
 * candidates still unreferenced by the newest remote index, discards successful
 * entries from the journal, and keeps failures for the next sweep. Never throws
 * for delete/journal failures (publication outcomes must not depend on cleanup).
 */
export async function sweepHeadlessOrphans(
  telegram: HeadlessTelegram,
  checkpointDir: string,
  tempDir: string,
  freshReferenceJson: IndexJson,
  log: (...args: unknown[]) => void,
): Promise<void> {
  const journal = new OrphanDeleteJournal(checkpointDir, log);
  let journaled: IndexPart[];
  try {
    journaled = await journal.load();
  } catch (err) {
    log('headless: sweep de órfãos não leu o journal:', err instanceof Error ? err.message : String(err));
    return;
  }
  if (!journaled.length) return;
  if (typeof telegram.deleteMessages !== 'function') {
    log(`headless: sweep adiado (deleteMessages ausente); ${journaled.length} parte(s) retidas no journal.`);
    return;
  }
  try {
    const referenceIndex = new IndexStore(path.join(tempDir, 'headless-reap-index.json'));
    referenceIndex.fromJSON(freshReferenceJson);
    const storage = { deleteMessages: telegram.deleteMessages } as unknown as WebdavStorage;
    const failedParts = await deleteOrphanParts(storage, referenceIndex, log, journaled);
    // deleteOrphanParts returns ONLY failures; "not failed" includes parts it
    // deliberately kept because the fresh reference still uses them. Discard
    // from the journal only parts actually deleted (attempted + not failed):
    // still-referenced candidates must stay journaled for a later sweep.
    const attemptedTags = new Set(
      journaled.filter((part) => !(part.chat && !part.dono) && !referenceIndex.usedTags().has(partTag(part)))
        .map((part) => partTag(part)),
    );
    const failedTags = new Set(failedParts.map((part) => partTag(part)));
    const succeededParts = journaled.filter(
      (part) => attemptedTags.has(partTag(part)) && !failedTags.has(partTag(part)),
    );
    if (succeededParts.length) {
      try {
        await journal.discard(succeededParts);
      } catch (err) {
        log('headless: sweep não atualizou o journal:', err instanceof Error ? err.message : String(err));
      }
    }
    if (failedParts.length > 0) {
      log(`headless: sweep: ${failedParts.length} parte(s) seguem retidas para a próxima varredura.`);
    }
  } catch (err) {
    log('headless: sweep de órfãos falhou:', err instanceof Error ? err.message : String(err));
  }
}
