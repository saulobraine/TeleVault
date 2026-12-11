// Live transfer tracker with monotonic progress and EWMA instantaneous speed.
import crypto = require('node:crypto');
import type { TransferTracker } from './types';

// Fix progresso (% mentindo): a fase 1 (receber+cifrar) NÃO pode subir o %
// do envio. Durante 'recebendo'/'aguardando-cripto', done avança no máximo
// até PREPARE_CEILING do total (etapa nomeada de preparação) — o % real de
// envio só nasce na fase 2, via set() em modo enviando, e 100% só no commit.
export const PREPARE_CEILING = 0.1;

export function trackerProgressCeiling(t: Pick<TransferTracker, 'type' | 'phase'>): number {
  // P3 (Nota A do review): a fase 1 (put.ts) mantém type='enviando' e só
  // muda phase ('aguardando-cripto'→'recebendo') — olhar phase ANTES do type,
  // senão o teto de preparação nunca pega a fase 1 e o % roxo sobe a ~100%
  // antes do envio. 'concluído' nunca é preparação.
  if (t.type !== 'concluído' && (t.phase === 'recebendo' || t.phase === 'aguardando-cripto')) return PREPARE_CEILING;
  // 'baixando' é entrega real por chunk (set após decrypt, antes do write do
  // mesmo buffer) — nunca preparação. Sem ele, o % do download travava em 10%.
  return t.type === 'enviando' || t.type === 'baixando' || (!t.type || t.type === 'concluído') ? 1 : PREPARE_CEILING;
}

/** Rebaseia o progresso na virada p/ envio: o que a fase 1 contou (teto de
 *  preparação) não é enviado. Chamado ao converter o tracker p/ 'enviando'
 *  com o sent inicial (bytes de partes retomadas já confirmadas). */
export function rebaseTrackerToSent(t: TransferTracker, sent: number): void {
  t.done = Math.max(0, Math.min(Number.isFinite(sent) ? sent : t.done, t.total));
  t._sampleDone = t.done;
  t._sampleAt = Date.now();
  t._changedAt = Date.now();
  t.speedBps = 0;
}

export function createTracker(
  active: Map<string, TransferTracker>,
  onActivity: () => void,
  type: string,
  name: string,
  total: number,
  relPath = '',
): TransferTracker {
  const id = crypto.randomBytes(4).toString('hex');
  const started = Date.now();
  const t: TransferTracker = {
    id,
    type,
    name,
    path: relPath || '',
    done: 0,
    total,
    started,
    speedBps: 0,
    _sampleAt: started,
    _sampleDone: 0,
    _changedAt: started,
    // Monotonic progress + EWMA (0.7/0.3) instantaneous speed over >= 250ms windows; resets on >3s stall.
    set(done: number): void {
      // Teto por fase: preparação (recebendo/aguardando-cripto) <=10%;
      // envio sobe pelo enviado real até 100%. Monotonicidade preservada
      // dentro de cada fase; a transição p/ enviando REBASEIA (done da fase 1
      // não conta como enviado — é o defeito que este teto corrige).
      const ceiling = trackerProgressCeiling(t);
      const capped = Number.isFinite(done) ? Math.min(done, t.total * ceiling) : t.done;
      const val = capped > t.done ? capped : t.done;
      const now = Date.now();
      const stalled = now - t._changedAt > 3000;
      const advanced = val > t.done;
      if (advanced) t._changedAt = now;
      t.done = val;
      const dt = now - t._sampleAt;
      if (dt < 250) return;
      t.speedBps = stalled ? 0 : t.speedBps * 0.7 + (((val - t._sampleDone) * 1000) / dt) * 0.3;
      t._sampleAt = now;
      t._sampleDone = val;
    },
  };
  active.set(id, t);
  onActivity();
  return t;
}