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

export interface PublicationReconciliationStorage {
  listConfirmedPublications(): Promise<Array<{ operationId: string; msgId: number }>>;
  completePublication(publicationId: string): Promise<void>;
}

type IndexNodeEvidence = { fileId?: string; parts?: ReadonlyArray<{ msgId: number; partIndex?: number }> };

function parsePartOperationId(operationId: string): { fileId: string; partIndex: number } | null {
  const match = /^(.*):part:(\d+)$/.exec(operationId);
  if (!match || !match[1]) return null;
  const partIndex = Number(match[2]);
  if (!Number.isSafeInteger(partIndex)) return null;
  return { fileId: match[1], partIndex };
}

/**
 * A confirmed Telegram journal is retired only when a durable WebDAV checkpoint
 * or canonical index proves the exact file/part/message tuple. Missing or
 * ambiguous evidence is retained for a later reconciliation; this is audit-only,
 * never age-based cleanup.
 */
export async function reconcileConfirmedPublications(
  storage: PublicationReconciliationStorage,
  checkpoints: readonly UploadCheckpoint[],
  indexNodes: ReadonlyArray<IndexNodeEvidence> = [],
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
    await reconcileOnePublication(storage, publication, checkpoints, indexNodes, result, log);
  }
  log(`[publication-reconcile] resumo inspected=${result.inspected} acknowledged=${result.acknowledged} missingEvidence=${result.missingEvidence} ambiguousEvidence=${result.ambiguousEvidence} invalidOperation=${result.invalidOperation} failed=${result.failed}`);
  return result;
}

async function reconcileOnePublication(
  storage: PublicationReconciliationStorage,
  publication: { operationId: string; msgId: number },
  checkpoints: readonly UploadCheckpoint[],
  indexNodes: ReadonlyArray<IndexNodeEvidence>,
  result: PublicationReconciliationResult,
  log: (...args: unknown[]) => void,
): Promise<void> {
  const parsed = parsePartOperationId(publication.operationId);
  if (!parsed) {
    result.unmatched++;
    result.invalidOperation++;
    log(`[publication-reconcile] preservado operationId=${publication.operationId} msgId=${publication.msgId} motivo=operation-id-invalido`);
    return;
  }
  const { fileId, partIndex } = parsed;
  const checkpointMatches = checkpoints.filter((checkpoint) =>
    checkpoint.fileId === fileId
    && checkpoint.parts.some((part) => part.partIndex === partIndex && part.msgId === publication.msgId),
  );
  const indexMatches = indexNodes.filter((node) => {
    if (node.fileId !== fileId || !Array.isArray(node.parts)) return false;
    return node.parts.some((part, index) => (part.partIndex ?? index) === partIndex && part.msgId === publication.msgId);
  });
  if (checkpointMatches.length > 1 || indexMatches.length > 1) {
    result.unmatched++;
    result.ambiguousEvidence++;
    const sources = [checkpointMatches.length > 1 ? 'checkpoint' : '', indexMatches.length > 1 ? 'indice' : ''].filter(Boolean).join('+');
    log(`[publication-reconcile] preservado operationId=${publication.operationId} msgId=${publication.msgId} motivo=evidencia-ambigua fontes=${sources}`);
    return;
  }
  if (checkpointMatches.length === 0 && indexMatches.length === 0) {
    result.unmatched++;
    result.missingEvidence++;
    log(`[publication-reconcile] preservado operationId=${publication.operationId} fileId=${fileId} partIndex=${partIndex} msgId=${publication.msgId} motivo=sem-evidencia-duravel`);
    return;
  }
  try {
    await storage.completePublication(publication.operationId);
    result.acknowledged++;
  } catch (error) {
    result.failed++;
    log(`[publication-reconcile] ack-pendente operationId=${publication.operationId} erro=${error instanceof Error ? error.message : String(error)}`);
  }
}
