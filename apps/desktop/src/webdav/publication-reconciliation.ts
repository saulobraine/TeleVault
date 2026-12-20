import type { UploadCheckpoint } from './upload-checkpoint';

export interface PublicationReconciliationResult {
  inspected: number;
  acknowledged: number;
  unmatched: number;
  failed: number;
  invalidOperation: number;
  ambiguousEvidence: number;
  missingEvidence: number;
}

/**
 * A confirmed Telegram journal is retired only when a durable WebDAV checkpoint
 * or canonical index proves the exact file/part/message tuple. Missing or
 * ambiguous evidence is retained for a later reconciliation; this is audit-only,
 * never age-based cleanup.
 */
export async function reconcileConfirmedPublications(
  storage: {
    listConfirmedPublications(): Promise<Array<{ operationId: string; msgId: number }>>;
    completePublication(publicationId: string): Promise<void>;
  },
  checkpoints: readonly UploadCheckpoint[],
  indexNodes: ReadonlyArray<{ fileId?: string; parts?: ReadonlyArray<{ msgId: number }> }> = [],
  log: (...args: unknown[]) => void = () => {},
): Promise<PublicationReconciliationResult> {
  const publications = await storage.listConfirmedPublications();
  const result: PublicationReconciliationResult = {
    inspected: publications.length,
    acknowledged: 0,
    unmatched: 0,
    failed: 0,
    invalidOperation: 0,
    ambiguousEvidence: 0,
    missingEvidence: 0,
  };

  for (const publication of publications) {
    const match = /^(.*):part:(\d+)$/.exec(publication.operationId);
    if (!match || !match[1] || !Number.isSafeInteger(Number(match[2]))) {
      result.unmatched++;
      result.invalidOperation++;
      log(`[publication-reconcile] preservado operationId=${publication.operationId} msgId=${publication.msgId} motivo=operation-id-invalido`);
      continue;
    }
    const fileId = match[1];
    const partIndex = Number(match[2]);
    const checkpointEvidence = checkpoints.filter((checkpoint) =>
      checkpoint.fileId === fileId &&
      checkpoint.parts.some((part) => part.partIndex === partIndex && part.msgId === publication.msgId),
    );
    const indexEvidence = indexNodes.filter((node) =>
      node.fileId === fileId && node.parts?.[partIndex]?.msgId === publication.msgId,
    );
    const ambiguousCheckpoint = checkpointEvidence.length > 1;
    const ambiguousIndex = indexEvidence.length > 1;
    if (ambiguousCheckpoint || ambiguousIndex) {
      result.unmatched++;
      result.ambiguousEvidence++;
      const sources = [ambiguousCheckpoint ? 'checkpoint' : '', ambiguousIndex ? 'indice' : ''].filter(Boolean).join('+');
      log(`[publication-reconcile] preservado operationId=${publication.operationId} msgId=${publication.msgId} motivo=evidencia-ambigua fontes=${sources}`);
      continue;
    }
    if (checkpointEvidence.length === 0 && indexEvidence.length === 0) {
      result.unmatched++;
      result.missingEvidence++;
      log(`[publication-reconcile] preservado operationId=${publication.operationId} fileId=${fileId} partIndex=${partIndex} msgId=${publication.msgId} motivo=sem-evidencia-duravel`);
      continue;
    }
    try {
      await storage.completePublication(publication.operationId);
      result.acknowledged++;
    } catch (error) {
      result.failed++;
      log(`[publication-reconcile] ack-pendente operationId=${publication.operationId} erro=${error instanceof Error ? error.message : String(error)}`);
    }
  }
  log(`[publication-reconcile] resumo inspected=${result.inspected} acknowledged=${result.acknowledged} missingEvidence=${result.missingEvidence} ambiguousEvidence=${result.ambiguousEvidence} invalidOperation=${result.invalidOperation} failed=${result.failed}`);
  return result;
}
