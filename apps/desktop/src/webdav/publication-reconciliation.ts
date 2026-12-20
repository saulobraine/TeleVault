import type { UploadCheckpoint } from './upload-checkpoint';

export interface PublicationReconciliationResult {
  inspected: number;
  acknowledged: number;
  unmatched: number;
  failed: number;
}

/**
 * A confirmed Telegram journal is retired only when a durable WebDAV checkpoint
 * proves the exact file/part/message tuple. Missing or ambiguous evidence is retained.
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
  };

  for (const publication of publications) {
    const match = /^(.*):part:(\d+)$/.exec(publication.operationId);
    if (!match || !match[1]) {
      result.unmatched++;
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
    const ambiguous = checkpointEvidence.length > 1 || indexEvidence.length > 1;
    if (ambiguous || (checkpointEvidence.length === 0 && indexEvidence.length === 0)) {
      result.unmatched++;
      const reason = ambiguous ? 'evidencia-ambigua' : 'sem-checkpoint-ou-indice-correspondente';
      log(`[publication-reconcile] preservado operationId=${publication.operationId} msgId=${publication.msgId} motivo=${reason}`);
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
  return result;
}
