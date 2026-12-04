'use strict';
// Per-chat cadence: minimum interval between messages to the same destination,
// plus a FLOOD_WAIT-imposed pause. One responsibility only — per-chat state.

export type ChatKind = 'private' | 'group';

export class ChatThrottle {
  private readonly _privateMs: number;
  private readonly _groupMs: number;
  private readonly _last = new Map<unknown, number>();
  private readonly _paused = new Map<unknown, number>();

  constructor(privateMs: number, groupMs: number) {
    this._privateMs = privateMs;
    this._groupMs = groupMs;
  }

  isBlocked(chatId: unknown, kind: ChatKind, now: number): boolean {
    return this.eligibleAt(chatId, kind, now) > now;
  }

  /** Epoch ms at which the chat accepts a send again. */
  eligibleAt(chatId: unknown, kind: ChatKind, _now: number): number {
    const paused = this._paused.get(chatId) ?? 0;
    const last = this._last.get(chatId);
    if (last === undefined) return paused;
    return Math.max(paused, last + this._intervalFor(kind));
  }

  markSent(chatId: unknown, now: number): void {
    this._last.set(chatId, now);
  }

  /** Blocks the chat until `until` (epoch ms) because of a flood. */
  pause(chatId: unknown, until: number): void {
    this._paused.set(chatId, until);
  }

  private _intervalFor(kind: ChatKind): number {
    return kind === 'private' ? this._privateMs : this._groupMs;
  }
}
