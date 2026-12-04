// Bounded FIFO ring buffer retaining sealed events with id lookup and counters.

import type { AuditCounts, SealedEvent } from './types';

interface MutableAuditCounts {
  total: number;
  ok: number;
  info: number;
  warn: number;
  err: number;
}

export class AuditRingBuffer {
  private readonly _capacity: number;
  private _events: SealedEvent[];
  private readonly _byId: Map<number, SealedEvent>;
  private _counts: MutableAuditCounts;

  constructor(maxEvents: number) {
    if (!Number.isInteger(maxEvents) || maxEvents < 1) {
      throw new RangeError('maxEvents deve ser um inteiro >= 1');
    }
    this._capacity = maxEvents;
    this._events = [];
    this._byId = new Map();
    this._counts = { total: 0, ok: 0, info: 0, warn: 0, err: 0 };
  }

  get capacity(): number {
    return this._capacity;
  }

  get size(): number {
    return this._events.length;
  }

  get counts(): AuditCounts {
    return { ...this._counts };
  }

  get lastEvent(): SealedEvent | null {
    if (!this._events.length) return null;
    return this._events[this._events.length - 1];
  }

  push(sealedEvent: SealedEvent): SealedEvent | null {
    const evicted = this._evictIfFull();
    this._events.push(sealedEvent);
    this._byId.set(sealedEvent.id, sealedEvent);
    this._counts.total += 1;
    const levelKey = sealedEvent.level.toLowerCase() as keyof MutableAuditCounts;
    this._counts[levelKey] = (this._counts[levelKey] || 0) + 1;
    return evicted;
  }

  private _evictIfFull(): SealedEvent | null {
    if (this._events.length < this._capacity) return null;

    const evicted = this._events.shift()!;
    this._byId.delete(evicted.id);
    return evicted;
  }

  findById(id: number): SealedEvent | null {
    return this._byId.get(id) || null;
  }

  findIndexById(id: number): number {
    return this._events.findIndex((event) => event.id === id);
  }

  at(index: number): SealedEvent {
    return this._events[index];
  }

  hashes(): string[] {
    return this._events.map((event) => event.eventHash);
  }

  filter(predicate: (event: SealedEvent) => boolean): SealedEvent[] {
    return this._events.filter(predicate);
  }

  toArray(): SealedEvent[] {
    return this._events;
  }

  clear(): void {
    this._events = [];
    this._byId.clear();
    this._counts = { total: 0, ok: 0, info: 0, warn: 0, err: 0 };
  }
}