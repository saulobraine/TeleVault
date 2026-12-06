'use strict';

import crypto = require('node:crypto');
import { StringSession } from 'telegram/sessions';
import { AuthKey } from 'telegram/crypto/AuthKey';
import { RequestState } from 'telegram/network/RequestState';

interface PatchedRequestPromise extends Promise<unknown> {
  reject?: (reason?: unknown) => void;
}

interface RequestStateInstance {
  promise?: PatchedRequestPromise;
  reject?: (reason?: unknown) => void;
}

interface RequestStatePrototype {
  resetPromise: (this: RequestStateInstance) => void;
  __tvRejectPatched?: boolean;
}

/**
 * Blindagem contra bug do GramJS (`MessagePacker.js` chama `state.promise.reject(...)`,
 * mas `reject` fica em `state.reject`), que derruba `MTProtoSender._sendLoop` com
 * `TypeError: state.promise.reject is not a function` em payloads acima de MAXIMUM_SIZE.
 */
export function patchGramJsRequestState(): void {
  const proto: RequestStatePrototype = Object.assign(RequestState.prototype);
  if (!proto || proto.__tvRejectPatched || typeof proto.resetPromise !== 'function') return;
  const origReset = proto.resetPromise;
  proto.resetPromise = function (this: RequestStateInstance): void {
    origReset.call(this);
    if (this.promise && typeof this.reject === 'function' && typeof this.promise.reject !== 'function') {
      this.promise.reject = this.reject;
    }
  };
  proto.__tvRejectPatched = true;
}

patchGramJsRequestState();

const DC_KEYS_DELIMITER = '::dckeys:';
const AUTH_KEY_BYTES = 256;

interface DcKeysEnvelope {
  v: 1;
  keys: Record<string, string>;
  sha256: string;
}

function splitSessionString(raw: string): { base: string; suffix: string } {
  const idx = raw.indexOf(DC_KEYS_DELIMITER);
  if (idx < 0) return { base: raw, suffix: '' };
  return { base: raw.slice(0, idx), suffix: raw.slice(idx + DC_KEYS_DELIMITER.length) };
}

function hashDcKeysMap(keys: Record<string, string>): string {
  const canonical = Object.keys(keys)
    .sort((a, b) => Number(a) - Number(b))
    .map((dc) => `${dc}:${keys[dc]}`)
    .join('|');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function decodeDcKeysEnvelope(suffix: string): Map<number, Buffer> {
  const result = new Map<number, Buffer>();
  if (!suffix) return result;
  try {
    const parsed = JSON.parse(Buffer.from(suffix, 'base64url').toString('utf8')) as Partial<DcKeysEnvelope>;
    if (!parsed || parsed.v !== 1 || !parsed.keys || typeof parsed.keys !== 'object') return result;
    if (typeof parsed.sha256 !== 'string' || parsed.sha256 !== hashDcKeysMap(parsed.keys)) return result;
    for (const [dcStr, b64] of Object.entries(parsed.keys)) {
      const dcId = Number(dcStr);
      if (!Number.isInteger(dcId) || dcId <= 0 || typeof b64 !== 'string') return new Map();
      const buf = Buffer.from(b64, 'base64');
      if (buf.length !== AUTH_KEY_BYTES) return new Map();
      result.set(dcId, buf);
    }
    return result;
  } catch {
    return new Map();
  }
}

function encodeDcKeysEnvelope(entries: Map<number, Buffer>): string {
  const keys: Record<string, string> = {};
  for (const [dcId, buf] of entries) {
    if (buf.length !== AUTH_KEY_BYTES) continue;
    keys[String(dcId)] = buf.toString('base64');
  }
  const envelope: DcKeysEnvelope = { v: 1, keys, sha256: hashDcKeysMap(keys) };
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
}

/**
 * GramJS StringSession extension that persists secondary DC AuthKeys (`_dcKeys`)
 * alongside the primary session, validating 256-byte key length and SHA-256 integrity
 * to avoid DH renegotiation and `AUTH_KEY_DUPLICATED` on secondary media DCs.
 */
export class PersistentDcSession extends StringSession {
  _dcKeys: Map<number, AuthKey>;
  private _pendingRawDcKeys: Map<number, Buffer>;

  constructor(session?: string) {
    const { base, suffix } = splitSessionString(session || '');
    super(base);
    this._dcKeys = new Map();
    this._pendingRawDcKeys = decodeDcKeysEnvelope(suffix);
  }

  override async load(): Promise<void> {
    await super.load();
    if (this.dcId && this.authKey) {
      this._dcKeys.set(this.dcId, this.authKey);
    }
    for (const [dcId, buf] of this._pendingRawDcKeys) {
      const ak = new AuthKey();
      await ak.setKey(buf);
      this._dcKeys.set(dcId, ak);
    }
    this._pendingRawDcKeys.clear();
  }

  override getAuthKey(dcId?: number): AuthKey | undefined {
    if (!dcId || dcId === this.dcId) return this.authKey;
    return this._dcKeys.get(dcId);
  }

  override setAuthKey(authKey?: AuthKey, dcId?: number): undefined {
    const raw = authKey?.getKey();
    if (authKey && (!raw || raw.length !== AUTH_KEY_BYTES)) return undefined;
    if (!dcId || dcId === this.dcId) {
      this.authKey = authKey;
      if (this.dcId && authKey) this._dcKeys.set(this.dcId, authKey);
      return undefined;
    }
    if (!authKey) {
      this._dcKeys.delete(dcId);
      return undefined;
    }
    this._dcKeys.set(dcId, authKey);
    return undefined;
  }

  /** Selectively invalidates a cached DC authKey (e.g. after `AUTH_KEY_DUPLICATED`). */
  invalidateDc(dcId: number): boolean {
    const hadDc = this._dcKeys.delete(dcId);
    const hadPending = this._pendingRawDcKeys.delete(dcId);
    if (dcId === this.dcId) {
      this.authKey = undefined;
      return true;
    }
    return hadDc || hadPending;
  }

  override save(): string {
    const base = super.save();
    if (!base) return '';
    const secondary = new Map<number, Buffer>();
    for (const [dcId, ak] of this._dcKeys) {
      if (dcId === this.dcId) continue;
      const raw = ak.getKey();
      if (raw && raw.length === AUTH_KEY_BYTES) secondary.set(dcId, raw);
    }
    for (const [dcId, buf] of this._pendingRawDcKeys) {
      if (dcId !== this.dcId && !secondary.has(dcId) && buf.length === AUTH_KEY_BYTES) {
        secondary.set(dcId, buf);
      }
    }
    if (secondary.size === 0) return base;
    return `${base}${DC_KEYS_DELIMITER}${encodeDcKeysEnvelope(secondary)}`;
  }
}
