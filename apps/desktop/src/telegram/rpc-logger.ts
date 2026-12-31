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

/** Saúde observada do transporte RPC MTProto. */
export interface RpcHealth {
  lastRpcOkAt: number | null;
  lastRpcLatencyMs: number | null;
}

/** Opções para sumarização/throttling de RPCs saudáveis. */
export interface InstrumentRpcOptions {
  /** Se definido, RPCs ok mais rápidos que este limiar são sumarizados em vez de logados linha a linha. */
  slowThresholdMs?: number;
  /** Intervalo (ms) para emitir o resumo periódico dos RPCs saudáveis. Default 30_000. */
  summaryIntervalMs?: number;
}

const RPC_HEALTH = new WeakMap<object, RpcHealth>();

/** Último RPC bem-sucedido e latência registrada para um cliente MTProto. */
export function getRpcHealth(target: object): RpcHealth {
  const health = RPC_HEALTH.get(target);
  return health ? { ...health } : { lastRpcOkAt: null, lastRpcLatencyMs: null };
}

/**
 * Envolve `client.invoke` para registrar cada RPC: método, detalhe mínimo da
 * requisição, duração e retorno resumido ou erro (código/mensagem/retry_after).
 * Sempre atualiza `getRpcHealth(target)` com `lastRpcOkAt` e `lastRpcLatencyMs`.
 * Quando `options.slowThresholdMs` é informado, loga apenas lentos/erros e
 * sumariza RPCs saudáveis no intervalo `summaryIntervalMs`.
 * Nunca registra segredos nem conteúdo de arquivos/mensagens — só nomes, ids,
 * tamanhos e tempos. Exportado para teste.
 */
export function instrumentRpc(
  target: RpcInstrumentable,
  log: (line: string) => void,
  now: () => number = Date.now,
  options: InstrumentRpcOptions = {},
): void {
  const original = target.invoke;
  if (typeof original !== 'function') return;
  const slowThresholdMs = typeof options.slowThresholdMs === 'number' && options.slowThresholdMs > 0
    ? options.slowThresholdMs
    : null;
  const summaryIntervalMs = Math.max(1_000, Number(options.summaryIntervalMs) || 30_000);
  let summaryCount = 0;
  let summaryTotalMs = 0;
  let summaryMaxMs = 0;
  let summarySince = now();

  const flushSummary = (currentTime: number): void => {
    if (summaryCount === 0 || currentTime - summarySince < summaryIntervalMs) return;
    const avgMs = Math.round(summaryTotalMs / summaryCount);
    log(`RPC summary ok=${summaryCount} avg=${avgMs}ms max=${summaryMaxMs}ms window=${currentTime - summarySince}ms`);
    summaryCount = 0;
    summaryTotalMs = 0;
    summaryMaxMs = 0;
    summarySince = currentTime;
  };

  target.invoke = async function (request: unknown, ...rest: unknown[]): Promise<unknown> {
    const method = rpcMethodName(request);
    if (RPC_LOG_SKIP.has(method)) return original.call(target, request, ...rest);
    const detail = rpcRequestDetail(request);
    const t0 = now();
    try {
      const result = await original.call(target, request, ...rest);
      const finishedAt = now();
      const elapsedMs = Math.max(0, finishedAt - t0);
      RPC_HEALTH.set(target, { lastRpcOkAt: finishedAt, lastRpcLatencyMs: elapsedMs });
      if (slowThresholdMs !== null && elapsedMs < slowThresholdMs) {
        summaryCount += 1;
        summaryTotalMs += elapsedMs;
        if (elapsedMs > summaryMaxMs) summaryMaxMs = elapsedMs;
        flushSummary(finishedAt);
      } else {
        log(`RPC ${method}${detail} ${elapsedMs}ms ok${rpcResultDetail(result)}`);
      }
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
