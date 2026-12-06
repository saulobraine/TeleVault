'use strict';

/** RPCs internos de altíssima frequência (keepalive) que só poluem o log. */
const RPC_LOG_SKIP = new Set<string>(['Ping', 'PingDelayDisconnect', 'updates.GetState', 'help.GetConfig']);

function rpcMethodName(request: unknown): string {
  if (request && typeof request === 'object') {
    const r = request as { className?: unknown; constructor?: { name?: string } };
    if (typeof r.className === 'string' && r.className) return r.className;
    if (r.constructor && typeof r.constructor.name === 'string' && r.constructor.name) return r.constructor.name;
  }
  return 'RPC';
}

function rpcRequestDetail(request: unknown): string {
  if (!request || typeof request !== 'object') return '';
  const r = request as Record<string, unknown>;
  const out: string[] = [];
  if (typeof r.filePart === 'number') out.push(`parte=${r.filePart}${typeof r.fileTotalParts === 'number' ? `/${r.fileTotalParts}` : ''}`);
  if (typeof r.offset === 'number' && typeof r.limit === 'number') out.push(`range=${r.offset}+${r.limit}`);
  const bytes = r.bytes as { length?: unknown } | undefined;
  if (bytes && typeof bytes.length === 'number') out.push(`${bytes.length}B`);
  if (typeof r.limit === 'number' && typeof r.offset !== 'number') out.push(`limit=${r.limit}`);
  if (typeof r.id === 'number') out.push(`msg=${r.id}`);
  const peers = r.peers ?? r.chats;
  if (Array.isArray(peers)) out.push(`peers=${peers.length}`);
  return out.length ? ` [${out.join(' ')}]` : '';
}

function rpcResultDetail(result: unknown): string {
  if (result === null || result === undefined) return ' =null';
  if (typeof result === 'boolean') return ` =${result}`;
  if (typeof result === 'number') return ` =${result}`;
  if (typeof result === 'string') return ` =${result.length}B`;
  if (Array.isArray(result)) return ` =[${result.length}]`;
  if (typeof result === 'object') {
    const o = result as Record<string, unknown>;
    const out: string[] = [];
    if (typeof o.id === 'number') out.push(`id=${o.id}`);
    if (Array.isArray(o.messages)) out.push(`msgs=${o.messages.length}`);
    if (Array.isArray(o.updates)) out.push(`upd=${o.updates.length}`);
    if (Array.isArray(o.chats)) out.push(`chats=${o.chats.length}`);
    const bytes = o.bytes as { length?: unknown } | undefined;
    if (bytes && typeof bytes.length === 'number') out.push(`${bytes.length}B`);
    return out.length ? ` [${out.join(' ')}]` : '';
  }
  return '';
}

/** Superfície mínima do cliente MTProto que precisamos instrumentar. */
export interface RpcInstrumentable {
  invoke?: (...args: unknown[]) => Promise<unknown>;
}

/**
 * Envolve `client.invoke` para registrar cada RPC: método, detalhe mínimo da
 * requisição, duração e retorno resumido ou erro (código/mensagem/retry_after).
 * Nunca registra segredos nem conteúdo de arquivos/mensagens — só nomes, ids,
 * tamanhos e tempos. Exportado para teste.
 */
export function instrumentRpc(
  target: RpcInstrumentable,
  log: (line: string) => void,
  now: () => number = Date.now,
): void {
  const original = target.invoke;
  if (typeof original !== 'function') return;
  target.invoke = async function (request: unknown, ...rest: unknown[]): Promise<unknown> {
    const method = rpcMethodName(request);
    if (RPC_LOG_SKIP.has(method)) return original.call(target, request, ...rest);
    const detail = rpcRequestDetail(request);
    const t0 = now();
    try {
      const result = await original.call(target, request, ...rest);
      log(`RPC ${method}${detail} ${now() - t0}ms ok${rpcResultDetail(result)}`);
      return result;
    } catch (e) {
      const err = e as { code?: unknown; errorMessage?: unknown; seconds?: unknown; message?: unknown };
      const code = err && err.code !== undefined ? err.code : '';
      const msg = err ? err.errorMessage ?? err.message ?? '' : String(e);
      const retry = err && typeof err.seconds === 'number' ? ` retry_after=${err.seconds}s` : '';
      log(`RPC ${method}${detail} ${now() - t0}ms ERR ${String(code)} ${String(msg)}${retry}`);
      throw e;
    }
  };
}
