'use strict';
// Persistent config store (JSON file) with atomic writes and safeStorage encryption.

import fs = require('node:fs');
import path = require('node:path');
import { app } from 'electron';
import { normalizeStoredLocalRoots } from '../local-sync/folder-store';

export interface ConfigStore {
  file: string;
  data: Record<string, unknown>;
}

const SECRET_KEYS = Object.freeze(['apiHash', 'session', 'masterKey', 'webdavToken']);

interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (value: string) => Buffer;
  decryptString: (value: Buffer) => string;
}

/**
 * safeStorage only reports availability after `app.whenReady()` on Windows, so this
 * must never be captured at module load — it is resolved per call.
 */
function getSafeStorage(): SafeStorageLike | null {
  try {
    const { safeStorage } = require('electron') as { safeStorage?: SafeStorageLike };
    if (safeStorage && safeStorage.isEncryptionAvailable()) return safeStorage;
    return null;
  } catch {
    return null;
  }
}

export function isEncryptionAvailable(): boolean {
  return getSafeStorage() !== null;
}

function encryptIfAvailable(value: string): string | undefined {
  return getSafeStorage()?.encryptString(value).toString('base64');
}

function decryptIfAvailable(base64Value: string): string | undefined {
  const storage = getSafeStorage();
  if (!storage) return undefined;
  try {
    return storage.decryptString(Buffer.from(base64Value, 'base64'));
  } catch {
    return undefined;
  }
}

function normalizeBotTokens(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const token = typeof item === 'string' ? item.trim() : '';
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function parseBotTokensJson(raw: string): string[] {
  try {
    return normalizeBotTokens(JSON.parse(raw));
  } catch {
    return [];
  }
}

interface StoredBotEntry {
  id: string;
  name: string;
  token: string;
  enabled: boolean;
  disabledReason?: string;
  disabledAt?: number;
  disabledSource?: 'manual' | 'automatic';
}

function normalizeStoredBots(raw: unknown): StoredBotEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredBotEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') continue;
    const token = typeof item.token === 'string' ? item.token.trim() : '';
    if (!token || seen.has(token)) continue;
    seen.add(token);
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `bot-${out.length + 1}`;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : `Bot ${out.length + 1}`;
    const enabled = item.enabled !== false;
    const disabledSource = item.disabledSource === 'automatic' || item.disabledSource === 'manual'
      ? item.disabledSource
      : (enabled ? undefined : 'manual');
    const disabledReason = typeof item.disabledReason === 'string' ? item.disabledReason.slice(0, 500) : undefined;
    const disabledAt = Number.isFinite(Number(item.disabledAt)) ? Number(item.disabledAt) : undefined;
    out.push({ id, name, token, enabled, ...(disabledReason ? { disabledReason } : {}), ...(disabledAt ? { disabledAt } : {}), ...(disabledSource ? { disabledSource } : {}) });
  }
  return out;
}

function parseBotsJson(raw: string): StoredBotEntry[] {
  try {
    return normalizeStoredBots(JSON.parse(raw));
  } catch {
    return [];
  }
}

const RATE_LIMIT_KEYS = new Set(['uploadLimitKibPerSec', 'downloadLimitKibPerSec']);

function normalizeRateLimitKib(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return 0;
  return numeric;
}

function normalizeTuningRateLimits(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of RATE_LIMIT_KEYS) {
    if (key in copy) copy[key] = normalizeRateLimitKib(copy[key]);
  }
  return copy;
}

function normalizeConfigValue(key: string, value: unknown): unknown {
  if (RATE_LIMIT_KEYS.has(key)) return normalizeRateLimitKib(value);
  if (key === 'tuning') return normalizeTuningRateLimits(value);
  if (key === 'localRoots') return normalizeStoredLocalRoots(value);
  return value;
}

function migrateLegacyBotTokens(tokens: string[]): StoredBotEntry[] {
  return tokens.map((token, idx) => ({ id: `bot-${idx + 1}`, name: `Bot ${idx + 1}`, token, enabled: true }));
}

export function loadConfig(file: string): ConfigStore {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return { file, data: {} };
  }

  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'botsEnc') {
      const decrypted = decryptIfAvailable(String(value));
      if (decrypted !== undefined) {
        data.bots = parseBotsJson(decrypted);
        continue;
      }
      data.botsEnc = value;
      continue;
    }
    if (key === 'bots') {
      data.bots = normalizeStoredBots(value);
      continue;
    }
    if (key === 'botTokensEnc') {
      const decrypted = decryptIfAvailable(String(value));
      if (decrypted !== undefined) {
        data.botTokens = parseBotTokensJson(decrypted);
        continue;
      }
      data.botTokensEnc = value;
      continue;
    }
    if (key === 'botTokens') {
      data.botTokens = normalizeBotTokens(value);
      continue;
    }
    if (key.endsWith('Enc') && SECRET_KEYS.includes(key.slice(0, -3))) {
      const decrypted = decryptIfAvailable(String(value));
      // Keep the encrypted blob when decryption is unavailable so a later run can retry.
      data[decrypted !== undefined ? key.slice(0, -3) : key] = decrypted !== undefined ? decrypted : value;
      continue;
    }
    data[key] = normalizeConfigValue(key, value);
  }
  if (!Array.isArray(data.bots) && Array.isArray(data.botTokens) && data.botTokens.length > 0) {
    data.bots = migrateLegacyBotTokens(data.botTokens as string[]);
  }
  return { file, data };
}

export function saveConfig(store: ConfigStore): void {
  fs.mkdirSync(path.dirname(store.file), { recursive: true });
  const output: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(store.data)) {
    if (key === 'bots') {
      const bots = normalizeStoredBots(value);
      if (bots.length === 0) continue;
      const encrypted = encryptIfAvailable(JSON.stringify(bots));
      if (encrypted !== undefined) {
        output.botsEnc = encrypted;
        continue;
      }
      // No safeStorage: bot tokens are secrets — never persist them in the clear.
      continue;
    }
    if (key === 'botTokens') {
      const tokens = normalizeBotTokens(value);
      if (tokens.length === 0) continue;
      const encrypted = encryptIfAvailable(JSON.stringify(tokens));
      if (encrypted !== undefined) {
        output.botTokensEnc = encrypted;
        continue;
      }
      // No safeStorage: bot tokens are secrets — never persist them in the clear.
      continue;
    }
    if (!SECRET_KEYS.includes(key) || value === undefined || value === null || value === '') {
      output[key] = normalizeConfigValue(key, value);
      continue;
    }
    const encrypted = encryptIfAvailable(String(value));
    if (encrypted !== undefined) {
      output[`${key}Enc`] = encrypted;
      continue;
    }
    // No safeStorage: never persist any secret in the clear (fail closed).
    // Omitting is the established behavior for masterKey; apiHash/session/
    // webdavToken follow the same rule instead of silently downgrading.
    continue;
  }

  const payload = JSON.stringify(output, null, 2);
  const existing = pendingConfigWrites.get(store.file);
  if (existing) {
    existing.payload = payload;
    existing.dirty = true;
    existing.chain = existing.chain.then(() => drainConfigWrite(store.file)).catch(() => {});
  } else {
    const entry = { payload, dirty: true, chain: Promise.resolve() };
    pendingConfigWrites.set(store.file, entry);
    entry.chain = drainConfigWrite(store.file).catch(() => {});
  }
}

const pendingConfigWrites = new Map<string, { payload: string; chain: Promise<void>; dirty: boolean }>();

async function drainConfigWrite(file: string): Promise<void> {
  const entry = pendingConfigWrites.get(file);
  if (!entry) return;
  while (entry.dirty) {
    entry.dirty = false;
    const payload = entry.payload;
    const tmp = `${file}.tmp`;
    await fs.promises.writeFile(tmp, payload);
    await fs.promises.rename(tmp, file);
  }
}

export async function flushConfigSaves(): Promise<void> {
  await Promise.all([...pendingConfigWrites.values()].map((e) => e.chain));
}

export function flushConfigSavesSync(): void {
  for (const [file, entry] of pendingConfigWrites.entries()) {
    if (!entry.dirty) continue;
    entry.dirty = false;
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, entry.payload);
      fs.renameSync(tmp, file);
    } catch {
      // Best-effort flush on exit
    }
  }
}

export function getConfigPath(dataDir: string): string {
  return path.join(dataDir, 'config.json');
}

/** Copies files from a previous data folder, never overwriting anything already present. */
export function recoverFilesFrom(previousDirs: string[], targetDir: string): string[] {
  const recovered: string[] = [];
  if (!fs.existsSync(targetDir)) return recovered;

  for (const previousDir of previousDirs) {
    if (!previousDir || previousDir === targetDir || !fs.existsSync(previousDir)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(previousDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const src = path.join(previousDir, entry);
      const dst = path.join(targetDir, entry);
      try {
        if (!fs.statSync(src).isFile() || fs.existsSync(dst)) continue;
        fs.copyFileSync(src, dst);
        recovered.push(entry);
      } catch {
        // Skip unreadable entries; recovery is best-effort.
      }
    }
  }
  return recovered;
}

/** Recovers data written by the 1.3.1 pre-release build, which used the `TeleVault` subfolder. */
export function recoverLegacyDataDir(userDataDir: string = app.getPath('userData')): string[] {
  return recoverFilesFrom([path.join(userDataDir, 'TeleVault')], path.join(userDataDir, 'dados'));
}
