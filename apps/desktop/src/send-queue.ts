'use strict';
// Producer -> worker async send queue. Orchestrates its collaborators; each one
// owns a single responsibility (global throughput, per-chat cadence, flood
// translation). ponytail: config fields live on the object; extract a
// `SendQueueConfig` if this grows.
import { parseFloodWait } from './flood';
import { TokenBucket } from './token-bucket';
import { ChatThrottle } from './chat-throttle';
import type { ChatKind } from './chat-throttle';

export interface OutgoingMessage {
  id?: string;
  chatId: string;
  kind: ChatKind;
  text?: string;
  media?: unknown[];
  priority?: number;
}

export interface SendQueueSender {
  sendMessage(chatId: string, text: string): Promise<unknown>;
  sendMediaGroup(chatId: string, media: unknown[]): Promise<unknown>;
}

export interface SendQueueOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  maxPerSecond?: number;
  privateIntervalMs?: number;
  groupIntervalMs?: number;
  floodMarginMs?: number;
  maxMediaGroup?: number;
  maxAttempts?: number;
  jitterMs?: number;
  onError?: (err: unknown, message: OutgoingMessage, attempts: number) => void;
  onFlood?: (chatId: string, seconds: number) => void;
}

interface QueueItem {
  message: OutgoingMessage;
  priority: number;
  attempts: number;
  notBefore: number;
  seq: number;
}

function compareItems(a: QueueItem, b: QueueItem): number {
  if (b.priority !== a.priority) return b.priority - a.priority;
  return a.seq - b.seq;
}

/** Splits media into groups of at most `max` items (for `sendMediaGroup`). */
export function splitIntoMediaGroups<T>(media: readonly T[], max: number): T[][] {
  const size = Math.max(1, Math.floor(max));
  const groups: T[][] = [];
  for (let i = 0; i < media.length; i += size) groups.push(media.slice(i, i + size));
  return groups;
}

export class SendQueue {
  private readonly _sender: SendQueueSender;
  private readonly _bucket: TokenBucket;
  private readonly _throttle: ChatThrottle;
  private readonly _floodMarginMs: number;
  private readonly _maxMediaGroup: number;
  private readonly _maxAttempts: number;
  private readonly _jitterMs: number;
  private readonly _now: () => number;
  private readonly _sleep: (ms: number) => Promise<unknown>;
  private readonly _onError: (err: unknown, message: OutgoingMessage, attempts: number) => void;
  private readonly _onFlood: (chatId: string, seconds: number) => void;
  private _items: QueueItem[] = [];
  private _seq = 0;
  private _running = false;
  private _loop: Promise<void> | null = null;

  constructor(sender: SendQueueSender, options: SendQueueOptions = {}) {
    const now = options.now ?? Date.now;
    this._sender = sender;
    this._now = now;
    this._sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this._bucket = new TokenBucket(options.maxPerSecond ?? 25, now);
    this._throttle = new ChatThrottle(options.privateIntervalMs ?? 1100, options.groupIntervalMs ?? 3500);
    this._floodMarginMs = options.floodMarginMs ?? 2000;
    this._maxMediaGroup = options.maxMediaGroup ?? 10;
    this._maxAttempts = options.maxAttempts ?? 6;
    this._jitterMs = options.jitterMs ?? 0;
    this._onError = options.onError ?? (() => {});
    this._onFlood = options.onFlood ?? (() => {});
  }

  get size(): number {
    return this._items.length;
  }

  /** Producer: adds a message to the queue. */
  enqueue(message: OutgoingMessage): void {
    this._items.push({ message, priority: message.priority ?? 0, attempts: 0, notBefore: 0, seq: this._seq++ });
    this._items.sort(compareItems);
  }

  start(): void {
    if (this._running) return;
    this._running = true;
    this._loop = this._run();
  }

  async stop(): Promise<void> {
    this._running = false;
    if (!this._loop) return;
    await this._loop;
    this._loop = null;
  }

  private async _run(): Promise<void> {
    while (this._running) await this._tick();
  }

  private async _tick(): Promise<void> {
    const item = this._pick(this._now());
    if (!item) {
      await this._sleep(this._idleDelay());
      return;
    }
    return this._send(item);
  }

  private _pick(now: number): QueueItem | null {
    const item = this._items.find((candidate) => !this._blocked(candidate, now));
    if (!item) return null;
    return this._bucket.take() ? item : null;
  }

  private _blocked(item: QueueItem, now: number): boolean {
    if (item.notBefore > now) return true;
    return this._throttle.isBlocked(item.message.chatId, item.message.kind, now);
  }

  private async _send(item: QueueItem): Promise<void> {
    this._remove(item);
    if (this._jitterMs > 0) await this._sleep(Math.random() * this._jitterMs);
    await this._attempt(item);
  }

  private async _attempt(item: QueueItem): Promise<void> {
    try {
      await this._dispatch(item.message);
      this._throttle.markSent(item.message.chatId, this._now());
    } catch (err) {
      this._onFailure(item, err);
    }
  }

  private _onFailure(item: QueueItem, err: unknown): void {
    const flood = parseFloodWait(err);
    if (flood !== null) return this._onFloodFailure(item, flood);
    this._onGenericFailure(item, err);
  }

  private _onFloodFailure(item: QueueItem, seconds: number): void {
    const now = this._now();
    this._throttle.pause(item.message.chatId, now + seconds * 1000 + this._floodMarginMs);
    this._onFlood(item.message.chatId, seconds);
    this._requeue(item, now, item.priority + 1000);
  }

  private _onGenericFailure(item: QueueItem, err: unknown): void {
    item.attempts += 1;
    if (item.attempts >= this._maxAttempts) return this._onError(err, item.message, item.attempts);
    this._requeue(item, this._now() + 1000 * item.attempts, item.priority);
  }

  private _requeue(item: QueueItem, notBefore: number, priority: number): void {
    item.notBefore = notBefore;
    item.priority = priority;
    this._items.push(item);
    this._items.sort(compareItems);
  }

  private _remove(item: QueueItem): void {
    const index = this._items.indexOf(item);
    if (index !== -1) this._items.splice(index, 1);
  }

  private async _dispatch(message: OutgoingMessage): Promise<void> {
    const media = message.media ?? [];
    if (media.length === 0) {
      await this._sender.sendMessage(message.chatId, message.text ?? '');
      return;
    }
    await this._sendMediaGroups(message, media);
  }

  private async _sendMediaGroups(message: OutgoingMessage, media: readonly unknown[]): Promise<void> {
    for (const group of splitIntoMediaGroups(media, this._maxMediaGroup)) {
      await this._sender.sendMediaGroup(message.chatId, group);
    }
    if (!message.text) return;
    await this._sender.sendMessage(message.chatId, message.text);
  }

  private _idleDelay(): number {
    const now = this._now();
    const waits = this._items
      .map((item) => this._eligibleAt(item, now) - now)
      .concat(this._bucket.waitMs())
      .filter((wait) => wait > 0);
    if (waits.length === 0) return 1000;
    return Math.max(1, Math.min(...waits));
  }

  private _eligibleAt(item: QueueItem, now: number): number {
    if (item.notBefore > now) return item.notBefore;
    return this._throttle.eligibleAt(item.message.chatId, item.message.kind, now);
  }
}
