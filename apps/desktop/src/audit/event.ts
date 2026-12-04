// Event normalization, canonical hashing, sealing, filtering, and formatting.

import { METADATA_KEYS, VALID_CATEGORIES, VALID_LEVELS, type MetadataKey } from './constants';
import { AuditHashPrimitives } from './hash-primitives';
import type {
  AuditFilterInput,
  AuditMetadata,
  BaseEventInput,
  NormalizedFilter,
  SealedEvent,
  SealedInput,
} from './types';

export class AuditEvent {
  static normalizeLevel(level: unknown): string {
    const upper = String(level ?? 'INFO').trim().toUpperCase();
    if (!VALID_LEVELS.includes(upper as (typeof VALID_LEVELS)[number])) {
      throw new RangeError(`Nível de auditoria inválido: "${String(level)}". Use: ${VALID_LEVELS.join(', ')}`);
    }
    return upper;
  }

  static normalizeCategory(category: unknown): string {
    const upper = String(category ?? 'CRYPTO').trim().toUpperCase();
    if (!VALID_CATEGORIES.includes(upper as (typeof VALID_CATEGORIES)[number])) {
      throw new RangeError(`Categoria de auditoria inválida: "${String(category)}". Use: ${VALID_CATEGORIES.join(', ')}`);
    }
    return upper;
  }

  static normalizeMetadata(raw: unknown): AuditMetadata {
    const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return Object.fromEntries(
      METADATA_KEYS.map((key) => [key, src[key] === undefined ? null : src[key]] as const)
    );
  }

  static canonicalPayload(event: BaseEventInput): string {
    return JSON.stringify({
      id: event.id,
      timestamp: event.timestamp,
      level: event.level,
      category: event.category,
      message: event.message,
      metadata: AuditEvent.normalizeMetadata(event.metadata),
      prevHash: event.prevHash,
    });
  }

  static computeHash(event: BaseEventInput): string {
    return AuditHashPrimitives.sha256Hex(Buffer.from(AuditEvent.canonicalPayload(event), 'utf8'));
  }

  static createSealed({ id, timestamp, level, category, message, metadata, prevHash, hmacKey }: SealedInput): SealedEvent {
    const normalizedMeta = AuditEvent.normalizeMetadata(metadata);
    const baseEvent: BaseEventInput = {
      id,
      timestamp,
      level,
      category,
      message,
      metadata: normalizedMeta,
      prevHash,
    };
    const eventHash = AuditEvent.computeHash(baseEvent);
    const hmac = AuditHashPrimitives.hmacSha256Hex(hmacKey, eventHash);

    return Object.freeze({
      ...baseEvent,
      metadata: Object.freeze(normalizedMeta),
      eventHash,
      hmac,
    });
  }

  static normalizeFilter(filter: AuditFilterInput = {}): NormalizedFilter {
    return {
      level: filter.level ? String(filter.level).toUpperCase() : null,
      category: filter.category ? String(filter.category).toUpperCase() : null,
      search: filter.search ? String(filter.search).toLowerCase() : null,
    };
  }

  static matchesFilter(event: SealedEvent, normalizedFilter: NormalizedFilter): boolean {
    if (normalizedFilter.level && event.level !== normalizedFilter.level) return false;
    if (normalizedFilter.category && event.category !== normalizedFilter.category) return false;
    if (!normalizedFilter.search) return true;

    return AuditEvent._searchHaystack(event).includes(normalizedFilter.search);
  }

  static _searchHaystack(event: SealedEvent): string {
    return [
      event.message,
      event.eventHash,
      event.prevHash,
      event.metadata.chunkId,
      event.metadata.sha256,
      event.metadata.nonce,
      event.metadata.mac,
      event.metadata.channel,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
  }

  static formatTime(isoTimestamp: unknown): string {
    const d = new Date(isoTimestamp as string);
    if (Number.isNaN(d.getTime())) return String(isoTimestamp);

    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  }

  static _formatMetadataParts(metadata: AuditMetadata): string[] {
    const pairs: Array<[string, unknown]> = [
      ['ChunkId', metadata.chunkId],
      ['Cipher', metadata.cipher],
      ['Nonce', metadata.nonce],
      ['MAC', metadata.mac],
      ['Channel', metadata.channel],
    ];
    return pairs
      .filter(([, value]) => Boolean(value))
      .map(([label, value]) => `${label}=${String(value)}`);
  }

  static formatLine(event: SealedEvent): string {
    const metaParts = AuditEvent._formatMetadataParts(event.metadata);
    const metaStr = metaParts.length ? ` | ${metaParts.join(' ')}` : '';
    return `[${AuditEvent.formatTime(event.timestamp)}] [${event.level}] [${event.category}] #${event.id} ${event.message}${metaStr} | Hash=${event.eventHash}`;
  }
}