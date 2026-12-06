// Live transfer tracker with monotonic progress and EWMA instantaneous speed.
import crypto = require('node:crypto');
import type { TransferTracker } from './types';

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
      const val = Number.isFinite(done) && done > t.done ? done : t.done;
      const now = Date.now();
      const stalled = now - t._changedAt > 3000;
      if (val > t.done) t._changedAt = now;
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