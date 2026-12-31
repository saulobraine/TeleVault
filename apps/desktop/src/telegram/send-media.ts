'use strict';

import crypto = require('node:crypto');
import bigInt = require('big-integer');
import { Api, TelegramClient } from 'telegram';
import { _fileToMedia } from 'telegram/client/uploads';

/** Stable positive signed-64-bit identity for one Telegram publication. */
export function deriveSendMediaRandomId(operationId: string, partIndex: number): string {
  if (!operationId || !Number.isSafeInteger(partIndex) || partIndex < 0) {
    throw new Error('Identidade de publicação inválida.');
  }
  const digest = crypto.createHash('sha256')
    .update(`televault:send-media:v1:${operationId}:${partIndex}`, 'utf8')
    .digest();
  digest[0] &= 0x7f;
  const value = BigInt(`0x${digest.subarray(0, 8).toString('hex')}`);
  return (value === 0n ? 1n : value).toString();
}

/**
 * Sends an already uploaded InputFile or a CustomFile using an explicit,
 * caller-persisted messages.SendMedia.randomId. GramJS sendFile does not expose it.
 */
export async function sendFileWithRandomId(
  client: TelegramClient,
  peer: unknown,
  options: Record<string, unknown>,
  randomId: string,
): Promise<Api.Message> {
  if (!/^[1-9][0-9]*$/.test(randomId) || BigInt(randomId) >= (1n << 63n)) {
    throw new Error('messages.SendMedia.randomId inválido.');
  }
  const entity = await client.getInputEntity(peer as never);
  const mediaOptions = {
    file: options.file as never,
    forceDocument: options.forceDocument === true,
    fileSize: typeof options.fileSize === 'number' ? options.fileSize : undefined,
    progressCallback: options.progressCallback as never,
    workers: typeof options.workers === 'number' ? options.workers : 1,
  };
  const { media } = await _fileToMedia(client, mediaOptions);
  if (!media) throw new Error('Não foi possível converter o arquivo para mídia do Telegram.');
  const request = new Api.messages.SendMedia({
    peer: entity,
    media,
    message: typeof options.caption === 'string' ? options.caption : '',
    randomId: bigInt(randomId),
  });
  const onPublicationState = options.onPublicationState as ((status: 'sending' | 'unknown' | 'rejected' | 'confirmed', msgId?: number) => Promise<void>) | undefined;
  // Persist 'sending' before bytes of the RPC are handed to the transport.
  if (onPublicationState) await onPublicationState('sending');
  let result: unknown;
  try {
    result = await client.invoke(request);
    const response = await client._getResponseMessage(request, result, entity) as unknown;
    if (!response || typeof response !== 'object' || !('id' in response)) {
      throw new Error('Telegram não retornou a mensagem publicada.');
    }
    const msgId = Number((response as { id: unknown }).id);
    if (!Number.isSafeInteger(msgId) || msgId <= 0) {
      throw new Error('Telegram retornou um ID de mensagem inválido após SendMedia.');
    }
    if (onPublicationState) await onPublicationState('confirmed', msgId);
    return response as Api.Message;
  } catch (error) {
    const detail = error as { errorMessage?: unknown; code?: unknown } | null;
    // A typed Telegram RPC rejection is a definitive negative response: the
    // server rejected this SendMedia and the owner may safely be replaced.
    // Transport errors and local response-decoding failures remain ambiguous.
    const rpcError = typeof detail?.errorMessage === 'string' ? detail.errorMessage.toUpperCase() : '';
    // Telegram may report RANDOM_ID_DUPLICATE while the original SendMedia is
    // still being processed (or after its update was missed). It is not proof
    // that publication failed; keep the original owner/lease for reconciliation.
    const ambiguousDuplicate = rpcError.includes('RANDOM_ID_DUPLICATE');
    const definitiveRpcRejection = rpcError.length > 0 && !ambiguousDuplicate;
    const failure = error instanceof Error ? error : new Error(String(error));
    if (definitiveRpcRejection) {
      if (onPublicationState) await onPublicationState('rejected');
      Object.assign(failure, { isMediaCommitAmbiguous: false, randomId });
      throw failure;
    }
    Object.assign(failure, { isMediaCommitAmbiguous: true, randomId });
    if (onPublicationState) await onPublicationState('unknown').catch(() => {});
    throw failure;
  }
}
