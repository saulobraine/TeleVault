'use strict';
// Runtime options manager: persists settings, propagates live upload limits,
// migrates cache directories safely, and triggers mount/remount when needed.
import fs = require('node:fs');
import fsp = require('node:fs/promises');
import path = require('node:path');
import {
  DEFAULT_TUNING,
  clampTransfers,
  clampLogicalPartMib,
  resolveTuning,
  toSerializableTuning,
} from '../tuning';
import type { SerializableTuning, Tuning } from '../tuning';
import type { Mounter } from '../mount';
import type { DriveServer } from '../webdav';
import type { BotConfigEntry, EngineConfig } from './engine-types';

export interface MaskedBotEntry {
  id: string;
  name: string;
  tokenMasked: string;
  hasToken: boolean;
  enabled: boolean;
  disabledReason?: string;
  disabledAt?: number;
  disabledSource?: 'manual' | 'automatic';
  healthStatus?: 'healthy' | 'limited' | 'validating' | 'unavailable' | 'invalid' | 'disabled';
  rateLimitedUntil?: number;
  inFlight?: number;
  floods?: number;
}

export interface BotPoolRuntimeStatus {
  id: string;
  healthStatus: 'healthy' | 'limited' | 'validating' | 'unavailable' | 'disabled';
  rateLimitedUntil?: number;
  inFlight: number;
  floods: number;
  disabledReason?: string;
  lastError?: string;
}

export interface RuntimeOptions {
  autoMount: boolean; autoStart: boolean; cacheSizeGB: number; cacheMaxGb: number;
  pastaCache: string; letraPreferida: string; modoMontagem: string; miniaturas: boolean;
  receberPreRelease: boolean;
  atualizacaoAutomatica: boolean;
  transfersSimultaneas: number; syncRootPath: string; partSizeMib: number;
  uploadLimitKibPerSec: number; downloadLimitKibPerSec: number; tuning: SerializableTuning;
  botTokenCount: number; botTokensMasked: string[]; bots: MaskedBotEntry[];
}

interface OptionsManagerDeps {
  dataDir: string;
  getConfig: () => EngineConfig;
  saveConfig: (cfg: EngineConfig) => void;
  getServer: () => DriveServer | null;
  getMounter: () => Mounter;
  isNativeMounted?: () => boolean;
  setNativeSyncRootPath?: (syncRootPath: string) => void;
  getStatus: () => string;
  getVaultStatus: () => string;
  hasApi: () => boolean;
  setMiniaturas: (enabled: boolean) => void;
  /** Applies the pre-release preference to the updater and re-checks immediately. */
  setReceberPreRelease?: (enabled: boolean) => void;
  /** Applies the automatic-update switch to the live updater. */
  setAtualizacaoAutomatica?: (enabled: boolean) => void;
  setTuning?: (tuning: Tuning) => void;
  setBotTokens?: (tokens: string[]) => void;
  setBots?: (bots: BotConfigEntry[]) => void;
  getBotPoolStatus?: () => BotPoolRuntimeStatus[];
  onTransfersChange?: () => void;
  mount: (letter?: string) => Promise<unknown>;
  unmount: () => Promise<void>;
  startServer: () => Promise<void>;
  emit: () => void;
  log: (...args: unknown[]) => void;
}

function sanitizeDriveLetter(raw: unknown): string | null {
  const clean = String(raw || '').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1);
  return clean || null;
}

function clampCacheGb(raw: unknown): number {
  return Math.max(1, Math.min(500, Number(raw) || 10));
}

function normalizeBotTokens(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\r\n,]+/) : []);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const token = typeof item === 'string' ? item.trim() : '';
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function maskBotToken(token: string): string {
  if (token.length <= 10) return '****';
  const colonIdx = token.indexOf(':');
  const prefixLen = colonIdx > 0 ? Math.min(colonIdx, 6) : 4;
  return `${token.slice(0, prefixLen)}...${token.slice(-4)}`;
}

function resolveStoredBots(cfg: EngineConfig): BotConfigEntry[] {
  if (Array.isArray(cfg.bots) && cfg.bots.length > 0) {
    return cfg.bots
      .filter((b) => b && typeof b.token === 'string' && b.token.trim().length > 0)
      .map((b, idx) => ({
        id: typeof b.id === 'string' && b.id.trim() ? b.id.trim() : `bot-${idx + 1}`,
        name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : `Bot ${idx + 1}`,
        token: b.token.trim(),
        enabled: b.enabled !== false,
        ...(b.disabledReason ? { disabledReason: b.disabledReason } : {}),
        ...(b.disabledAt ? { disabledAt: b.disabledAt } : {}),
        ...(b.disabledSource ? { disabledSource: b.disabledSource } : {}),
      }));
  }
  return normalizeBotTokens(cfg.botTokens).map((token, idx) => ({ id: `bot-${idx + 1}`, name: `Bot ${idx + 1}`, token, enabled: true }));
}

function mergeSubmittedBots(existing: BotConfigEntry[], raw: unknown): BotConfigEntry[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map(existing.map((b) => [b.id, b]));
  const seenTokens = new Set<string>();
  const out: BotConfigEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as { id?: unknown; name?: unknown; token?: unknown; enabled?: unknown } | null;
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `bot-${i + 1}`;
    const prev = byId.get(id);
    const rawToken = typeof item.token === 'string' ? item.token.trim() : '';
    const token = rawToken || prev?.token || '';
    if (!token || seenTokens.has(token)) continue;
    seenTokens.add(token);
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : (prev?.name || `Bot ${out.length + 1}`);
    const enabled = typeof item.enabled === 'boolean' ? item.enabled : (prev?.enabled !== false);
    const changed = enabled !== (prev?.enabled !== false);
    out.push({
      id, name, token, enabled,
      ...(enabled ? {} : {
        disabledReason: changed ? 'Desativada manualmente' : (prev?.disabledReason || 'Desativada manualmente'),
        disabledAt: changed ? Date.now() : prev?.disabledAt,
        disabledSource: changed ? 'manual' : (prev?.disabledSource || 'manual'),
      }),
    });
  }
  return out;
}

async function moveEntry(src: string, dst: string): Promise<void> {
  try {
    await fsp.rename(src, dst);
  } catch {
    await fsp.cp(src, dst, { recursive: true, force: false });
    await fsp.rm(src, { recursive: true, force: true });
  }
}

async function migrateCacheDirectory(oldDir: string | null | undefined, newDir: string, log: (...args: unknown[]) => void): Promise<void> {
  if (!newDir) return;
  await fsp.mkdir(newDir, { recursive: true });
  if (!oldDir || path.resolve(oldDir) === path.resolve(newDir) || !fs.existsSync(oldDir)) return;
  let entries: string[];
  try {
    entries = await fsp.readdir(oldDir);
  } catch {
    return;
  }
  for (const name of entries) {
    await moveEntry(path.join(oldDir, name), path.join(newDir, name));
  }
  if (log) log(`Cache migrado para ${newDir}.`);
}

export class OptionsManager {
  private readonly deps: OptionsManagerDeps;

  constructor(deps: OptionsManagerDeps) {
    this.deps = deps;
  }

  defaultCacheDir(): string {
    return path.join(this.deps.dataDir, 'cache');
  }

  _resolveConfigTuning(cfg: EngineConfig): Tuning {
    const stored = cfg.tuning && typeof cfg.tuning === 'object' ? cfg.tuning : {};
    // v1 defaults (0.5 / 10) accelerated back to the flood-producing rate too quickly.
    // Migrate only that exact legacy default pair; preserve deliberate custom values.
    if (cfg.uploadRecoveryPolicyVersion !== 2 && stored.decayFactor === 0.5 && stored.decayEvery === 10) {
      cfg.tuning = {
        ...stored,
        decayFactor: DEFAULT_TUNING.decayFactor,
        decayEvery: DEFAULT_TUNING.decayEvery,
      };
      cfg.uploadRecoveryPolicyVersion = 2;
      this.deps.saveConfig(cfg);
      this.deps.log('[tuning] política de recuperação de FLOOD_WAIT migrada para v2 (0.9 / 24).');
    }
    const base = cfg.tuning && typeof cfg.tuning === 'object' ? cfg.tuning : {};
    const merged: Record<string, unknown> = { ...base };
    if (cfg.partSizeMib !== undefined) merged.logicalPartMib = cfg.partSizeMib;
    if (cfg.transfersSimultaneas !== undefined) merged.transfers = cfg.transfersSimultaneas;
    if (cfg.uploadLimitKibPerSec !== undefined) merged.uploadLimitKibPerSec = cfg.uploadLimitKibPerSec;
    if (cfg.downloadLimitKibPerSec !== undefined) merged.downloadLimitKibPerSec = cfg.downloadLimitKibPerSec;
    return resolveTuning(merged);
  }

  read(): RuntimeOptions {
    const cfg = this.deps.getConfig();
    const cacheGb = cfg.cacheSizeGB || 10;
    const cacheDir = cfg.pastaCache || cfg.cacheDir || this.deps.getMounter().cacheDir || this.defaultCacheDir();
    const letter = cfg.letraPreferida || cfg.letter || 'T';
    const mountMode = process.platform === 'win32'
      ? 'cfapi'
      : (cfg.modoMontagem || cfg.mountMode || 'auto');
    const syncRootPath = cfg.syncRootPath || '';
    const resolvedTuning = this._resolveConfigTuning(cfg);
    const bots = resolveStoredBots(cfg);
    const botTokens = bots.map((b) => b.token);
    const runtimeById = new Map((this.deps.getBotPoolStatus?.() ?? []).map((status) => [status.id, status]));
    return {
      autoMount: cfg.autoMount !== false,
      autoStart: cfg.autoStart === true,
      cacheSizeGB: cacheGb,
      cacheMaxGb: cacheGb,
      pastaCache: cacheDir,
      letraPreferida: letter,
      modoMontagem: mountMode,
      miniaturas: cfg.miniaturas !== false,
      receberPreRelease: cfg.receberPreRelease === true,
      atualizacaoAutomatica: cfg.atualizacaoAutomatica !== false,
      transfersSimultaneas: resolvedTuning.transfers,
      syncRootPath,
      partSizeMib: resolvedTuning.logicalPartMib,
      uploadLimitKibPerSec: resolvedTuning.uploadLimitKibPerSec,
      downloadLimitKibPerSec: resolvedTuning.downloadLimitKibPerSec,
      tuning: toSerializableTuning(resolvedTuning),
      botTokenCount: botTokens.length,
      botTokensMasked: botTokens.map(maskBotToken),
      bots: bots.map((b) => {
        const runtime = runtimeById.get(b.id);
        const enabled = b.enabled !== false;
        const healthStatus = !enabled
          ? (b.disabledSource === 'automatic' ? 'invalid' : 'disabled')
          : (runtime?.healthStatus === 'disabled' ? 'invalid' : (runtime?.healthStatus ?? 'healthy'));
        const disabledReason = b.disabledReason || runtime?.disabledReason || runtime?.lastError;
        return {
          id: b.id,
          name: b.name,
          tokenMasked: maskBotToken(b.token),
          hasToken: true,
          enabled,
          healthStatus,
          inFlight: runtime?.inFlight ?? 0,
          floods: runtime?.floods ?? 0,
          ...(runtime?.rateLimitedUntil ? { rateLimitedUntil: runtime.rateLimitedUntil } : {}),
          ...(disabledReason ? { disabledReason } : {}),
          ...(b.disabledAt ? { disabledAt: b.disabledAt } : {}),
          ...(b.disabledSource ? { disabledSource: b.disabledSource } : {}),
        };
      }),
    };
  }

  _snapshotMountState() {
    const cfg = this.deps.getConfig();
    const mounter = this.deps.getMounter();
    return {
      wasMounted: Boolean(mounter.letter) || Boolean(this.deps.isNativeMounted?.()) || this.deps.getStatus() === 'montado',
      prevAutoMount: cfg.autoMount !== false,
      prevCacheGb: cfg.cacheSizeGB || 10,
      prevCacheDir: mounter.cacheDir || cfg.pastaCache || cfg.cacheDir || this.defaultCacheDir(),
      prevLetter: cfg.letraPreferida || cfg.letter || 'T',
      prevMode: cfg.modoMontagem || cfg.mountMode || 'auto',
      prevSyncRoot: cfg.syncRootPath || '',
      prevTuning: this._resolveConfigTuning(cfg),
    };
  }

  _applyBasicFields(o: Record<string, unknown>, cfg: EngineConfig): void {
    if ('autoMount' in o) cfg.autoMount = !!o.autoMount;
    if ('autoStart' in o) cfg.autoStart = !!o.autoStart;
    if ('miniaturas' in o) this.deps.setMiniaturas(!!o.miniaturas);
    if ('receberPreRelease' in o) {
      const enabled = o.receberPreRelease === true;
      // Only act on a real change: every form save repeats the current value and
      // must not kick off an update check each time.
      const changed = enabled !== (cfg.receberPreRelease === true);
      cfg.receberPreRelease = enabled;
      if (changed) this.deps.setReceberPreRelease?.(enabled);
    }
    if ('atualizacaoAutomatica' in o) {
      const enabled = o.atualizacaoAutomatica !== false;
      // Same guard as the pre-release toggle: a routine form save repeats the
      // current value and must not re-apply anything.
      const changed = enabled !== (cfg.atualizacaoAutomatica !== false);
      cfg.atualizacaoAutomatica = enabled;
      if (changed) this.deps.setAtualizacaoAutomatica?.(enabled);
    }
    const rawTransfers = 'transfersSimultaneas' in o
      ? o.transfersSimultaneas
      : ('transfers' in o ? o.transfers : undefined);
    if (rawTransfers !== undefined) {
      cfg.transfersSimultaneas = clampTransfers(rawTransfers);
    }
    if ('bots' in o && Array.isArray(o.bots)) {
      const merged = mergeSubmittedBots(resolveStoredBots(cfg), o.bots);
      cfg.bots = merged;
      cfg.botTokens = merged.map((b) => b.token);
      this.deps.setBots?.(merged);
      this.deps.setBotTokens?.(cfg.botTokens);
      return;
    }
    if ('botTokens' in o && o.botTokens !== undefined) {
      const tokens = normalizeBotTokens(o.botTokens);
      cfg.botTokens = tokens;
      cfg.bots = tokens.map((token, idx) => ({ id: `bot-${idx + 1}`, name: `Bot ${idx + 1}`, token }));
      this.deps.setBots?.(cfg.bots);
      this.deps.setBotTokens?.(tokens);
    }
  }

  _applyMountFields(o: Record<string, unknown>, cfg: EngineConfig, prevTuning: Tuning): void {
    const rawCacheGb = 'cacheMaxGb' in o ? o.cacheMaxGb : ('cacheSizeGB' in o ? o.cacheSizeGB : undefined);
    if (rawCacheGb !== undefined) cfg.cacheSizeGB = clampCacheGb(rawCacheGb);
    const rawLetter = 'letraPreferida' in o ? o.letraPreferida : ('letter' in o ? o.letter : undefined);
    if (rawLetter !== undefined) {
      const clean = sanitizeDriveLetter(rawLetter);
      if (clean) {
        cfg.letter = clean;
        cfg.letraPreferida = clean;
      }
    }
    const rawMode = 'modoMontagem' in o ? o.modoMontagem : ('mountMode' in o ? o.mountMode : undefined);
    this._applyMountModeField(cfg, rawMode);
    const rawPartMib = 'partSizeMib' in o
      ? o.partSizeMib
      : ('logicalPartMib' in o ? o.logicalPartMib : undefined);
    if (rawPartMib !== undefined) {
      cfg.partSizeMib = clampLogicalPartMib(rawPartMib);
    }
    this._applyTuningFields(o, cfg, prevTuning);
    this._applySyncRootOption(o, cfg);
    const rawCacheDir = 'pastaCache' in o ? o.pastaCache : ('cacheDir' in o ? o.cacheDir : undefined);
    if (rawCacheDir !== undefined) {
      const trimmed = String(rawCacheDir || '').trim();
      cfg.pastaCache = trimmed || this.defaultCacheDir();
      cfg.cacheDir = cfg.pastaCache;
    }
  }

  _applyTuningFields(o: Record<string, unknown>, cfg: EngineConfig, prevTuning: Tuning): void {
    const existing = cfg.tuning && typeof cfg.tuning === 'object' ? cfg.tuning : {};
    const incoming = o.tuning && typeof o.tuning === 'object' && !Array.isArray(o.tuning)
      ? (o.tuning as Record<string, unknown>)
      : {};
    const merged: Record<string, unknown> = { ...existing, ...incoming };
    if ('partSizeKib' in o && o.partSizeKib !== undefined) merged.partSizeKib = o.partSizeKib;
    const nextLogical = this._resolveLogicalPartMibField(o, incoming, cfg);
    if (nextLogical !== undefined) merged.logicalPartMib = nextLogical;
    const nextTransfers = this._resolveTransfersField(o, incoming, cfg);
    if (nextTransfers !== undefined) merged.transfers = nextTransfers;
    this._applyRateLimitOverrides(o, incoming, cfg, merged);

    // Híbrido: trio ecoado do DOM (sem edição real) re-deriva quando transfers muda;
    // edição real ou desligado (workers 0) é honrado por resolveTuning com teto.
    this._dropEchoedPrewarmOnTransfersChange(merged, prevTuning, clampTransfers(nextTransfers));

    const nextTuning = resolveTuning(merged);
    cfg.tuning = toSerializableTuning(nextTuning);
    cfg.partSizeMib = nextTuning.logicalPartMib;
    cfg.transfersSimultaneas = nextTuning.transfers;
    cfg.uploadLimitKibPerSec = nextTuning.uploadLimitKibPerSec;
    cfg.downloadLimitKibPerSec = nextTuning.downloadLimitKibPerSec;

    const server = this.deps.getServer();
    if (server && typeof server.setMaxUploads === 'function') {
      server.setMaxUploads(nextTuning.transfers);
    }
    this.deps.setTuning?.(nextTuning);
    this.deps.onTransfersChange?.();
  }

  private _dropEchoedPrewarmOnTransfersChange(merged: Record<string, unknown>, prevTuning: Tuning, nextTransfers: number): void {
    if (nextTransfers === prevTuning.transfers) return;
    if (prevTuning.prewarmWorkers === 0) return;
    if (!this._isEchoOfPersistedPrewarm(merged, prevTuning)) return;
    delete merged.prewarmWorkers;
    delete merged.prewarmMaxFiles;
    delete merged.prewarmMaxQueue;
  }

  private _isEchoOfPersistedPrewarm(merged: Record<string, unknown>, persisted: Tuning): boolean {
    return Number(merged.prewarmWorkers) === persisted.prewarmWorkers
      && Number(merged.prewarmMaxFiles) === persisted.prewarmMaxFiles
      && Number(merged.prewarmMaxQueue) === persisted.prewarmMaxQueue;
  }

  private _applyMountModeField(cfg: EngineConfig, rawMode: unknown): void {
    if (process.platform === 'win32') {
      cfg.modoMontagem = 'cfapi';
      cfg.mountMode = 'cfapi';
      return;
    }
    if (rawMode === undefined) return;
    const mode = String(rawMode || 'auto');
    if (mode === 'auto' || mode === 'rclone' || mode === 'cfapi') {
      cfg.modoMontagem = mode;
      cfg.mountMode = mode;
    }
  }

  private _resolveLogicalPartMibField(
    o: Record<string, unknown>,
    incoming: Record<string, unknown>,
    cfg: EngineConfig,
  ): unknown {
    if ('partSizeMib' in o || 'logicalPartMib' in o) return cfg.partSizeMib;
    if (incoming.logicalPartMib !== undefined || incoming.partSizeMib !== undefined) {
      return clampLogicalPartMib(incoming.logicalPartMib ?? incoming.partSizeMib);
    }
    return cfg.partSizeMib;
  }

  private _resolveTransfersField(
    o: Record<string, unknown>,
    incoming: Record<string, unknown>,
    cfg: EngineConfig,
  ): unknown {
    if ('transfersSimultaneas' in o || 'transfers' in o) return cfg.transfersSimultaneas;
    if (incoming.transfers !== undefined) return clampTransfers(incoming.transfers);
    return cfg.transfersSimultaneas;
  }

  private _applyRateLimitOverrides(
    o: Record<string, unknown>,
    incoming: Record<string, unknown>,
    cfg: EngineConfig,
    merged: Record<string, unknown>,
  ): void {
    const upload = 'uploadLimitKibPerSec' in o && o.uploadLimitKibPerSec !== undefined
      ? o.uploadLimitKibPerSec
      : (incoming.uploadLimitKibPerSec !== undefined ? incoming.uploadLimitKibPerSec : cfg.uploadLimitKibPerSec);
    if (upload !== undefined) merged.uploadLimitKibPerSec = upload;

    const download = 'downloadLimitKibPerSec' in o && o.downloadLimitKibPerSec !== undefined
      ? o.downloadLimitKibPerSec
      : (incoming.downloadLimitKibPerSec !== undefined ? incoming.downloadLimitKibPerSec : cfg.downloadLimitKibPerSec);
    if (download !== undefined) merged.downloadLimitKibPerSec = download;
  }

  _applySyncRootOption(o: Record<string, unknown>, cfg: EngineConfig): void {
    if (!('syncRootPath' in o) || o.syncRootPath === undefined) return;
    if (typeof o.syncRootPath !== 'string') {
      throw new Error('Pasta SyncRoot inválida: informe um caminho de pasta válido.');
    }
    const trimmed = o.syncRootPath.trim();
    if (trimmed) cfg.syncRootPath = trimmed;
  }

  _hasMountConfigChanged(snap: { prevCacheGb: number; prevLetter: string; prevMode: string; prevSyncRoot: string }, cfg: EngineConfig): boolean {
    const nextMode = cfg.modoMontagem || cfg.mountMode || 'auto';
    const nextLetter = cfg.letraPreferida || cfg.letter || 'T';
    const nextSyncRoot = cfg.syncRootPath || '';
    const syncRootChanged = (nextMode === 'cfapi' || snap.prevMode === 'cfapi') && nextSyncRoot !== snap.prevSyncRoot;
    return (cfg.cacheSizeGB || 10) !== snap.prevCacheGb
      || nextLetter !== snap.prevLetter
      || nextMode !== snap.prevMode
      || syncRootChanged;
  }

  async _applyCacheMigration(prevDir: string, nextDir: string): Promise<void> {
    await migrateCacheDirectory(prevDir, nextDir, this.deps.log);
    this.deps.getMounter().cacheDir = nextDir;
  }

  _canAutoMountNow(): boolean {
    const cfg = this.deps.getConfig();
    const status = this.deps.getStatus();
    if (this.deps.getVaultStatus() !== 'desbloqueado') return false;
    if (this.deps.getMounter().letter || this.deps.isNativeMounted?.()) return false;
    if (status === 'conectado') return true;
    return status === 'reconectando' && Boolean(cfg.session) && this.deps.hasApi();
  }


  async _autoMountIfRequestedNow(wasAutoMount: boolean): Promise<void> {
    if (wasAutoMount) return;
    const cfg = this.deps.getConfig();
    if (cfg.autoMount !== true) return;
    if (!this._canAutoMountNow()) return;
    await this.deps.startServer();
    await this.deps.mount(cfg.letter);
  }

  async apply(options: Record<string, unknown> = {}): Promise<RuntimeOptions> {
    const snap = this._snapshotMountState();
    const cfg = this.deps.getConfig();
    this._applyBasicFields(options, cfg);
    this._applyMountFields(options, cfg, snap.prevTuning);
    this.deps.saveConfig(cfg);
    this.deps.emit();

    const nextCacheDir = cfg.pastaCache || cfg.cacheDir || snap.prevCacheDir;
    const cacheDirChanged = path.resolve(nextCacheDir) !== path.resolve(snap.prevCacheDir);
    const mountChanged = cacheDirChanged || this._hasMountConfigChanged(snap, cfg);

    if (snap.wasMounted && mountChanged) {
      await this.deps.unmount();
      if (cacheDirChanged) await this._applyCacheMigration(snap.prevCacheDir, nextCacheDir);
      if (cfg.syncRootPath) this.deps.setNativeSyncRootPath?.(cfg.syncRootPath);
      await this.deps.mount(cfg.letter);
      return this.read();
    }

    if (cfg.syncRootPath) this.deps.setNativeSyncRootPath?.(cfg.syncRootPath);
    if (cacheDirChanged) await this._applyCacheMigration(snap.prevCacheDir, nextCacheDir);

    await this._autoMountIfRequestedNow(snap.prevAutoMount);

    return this.read();
  }
}

export { migrateCacheDirectory };