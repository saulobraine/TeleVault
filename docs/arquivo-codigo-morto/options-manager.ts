'use strict';
// Runtime options manager: persists settings, propagates live upload limits,
// migrates cache directories safely, and triggers mount/remount when needed.
const fs = require('fs');
const path = require('path');
const { clampTransfers } = require('../mount');

function sanitizeDriveLetter(raw) {
  const clean = String(raw || '').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1);
  return clean || null;
}

function clampCacheGb(raw) {
  return Math.max(1, Math.min(500, Number(raw) || 10));
}

async function moveEntry(src, dst) {
  try {
    await fs.promises.rename(src, dst);
  } catch {
    await fs.promises.cp(src, dst, { recursive: true, force: false });
    await fs.promises.rm(src, { recursive: true, force: true });
  }
}

async function migrateCacheDirectory(oldDir, newDir, log) {
  if (!newDir) return;
  await fs.promises.mkdir(newDir, { recursive: true });
  if (!oldDir || path.resolve(oldDir) === path.resolve(newDir) || !fs.existsSync(oldDir)) return;
  let entries = [];
  try {
    entries = await fs.promises.readdir(oldDir);
  } catch {
    return;
  }
  for (const name of entries) {
    await moveEntry(path.join(oldDir, name), path.join(newDir, name));
  }
  if (log) log(`Cache migrado para ${newDir}.`);
}

class OptionsManager {
  constructor(deps) {
    this.deps = deps;
  }

  defaultCacheDir() {
    return path.join(this.deps.dataDir, 'cache');
  }

  read() {
    const cfg = this.deps.getConfig();
    const cacheGb = cfg.cacheSizeGB || 10;
    const cacheDir = cfg.pastaCache || cfg.cacheDir || this.deps.getMounter().cacheDir || this.defaultCacheDir();
    const letter = cfg.letraPreferida || cfg.letter || 'T';
    const mountMode = cfg.modoMontagem || cfg.mountMode || 'auto';
    return {
      autoMount: cfg.autoMount !== false,
      autoStart: cfg.autoStart === true,
      cacheSizeGB: cacheGb,
      cacheMaxGb: cacheGb,
      pastaCache: cacheDir,
      letraPreferida: letter,
      modoMontagem: mountMode,
      miniaturas: cfg.miniaturas !== false,
      transfersSimultaneas: clampTransfers(cfg.transfersSimultaneas),
    };
  }

  _snapshotMountState() {
    const cfg = this.deps.getConfig();
    const mounter = this.deps.getMounter();
    return {
      wasMounted: Boolean(mounter.letter) || this.deps.getStatus() === 'montado',
      prevAutoMount: cfg.autoMount !== false,
      prevCacheGb: cfg.cacheSizeGB || 10,
      prevCacheDir: mounter.cacheDir || cfg.pastaCache || cfg.cacheDir || this.defaultCacheDir(),
      prevLetter: cfg.letraPreferida || cfg.letter || 'T',
      prevMode: cfg.modoMontagem || cfg.mountMode || 'auto',
    };
  }

  _applyBasicFields(o, cfg) {
    if ('autoMount' in o) cfg.autoMount = !!o.autoMount;
    if ('autoStart' in o) cfg.autoStart = !!o.autoStart;
    if ('miniaturas' in o) this.deps.setMiniaturas(o.miniaturas);
    if ('transfersSimultaneas' in o) {
      cfg.transfersSimultaneas = clampTransfers(o.transfersSimultaneas);
      const server = this.deps.getServer();
      if (server && typeof server.setMaxUploads === 'function') {
        server.setMaxUploads(cfg.transfersSimultaneas);
      }
    }
  }

  _applyMountFields(o, cfg) {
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
    if (rawMode !== undefined) {
      cfg.modoMontagem = String(rawMode || 'auto');
      cfg.mountMode = cfg.modoMontagem;
    }
    const rawCacheDir = 'pastaCache' in o ? o.pastaCache : ('cacheDir' in o ? o.cacheDir : undefined);
    if (rawCacheDir !== undefined) {
      const trimmed = String(rawCacheDir || '').trim();
      cfg.pastaCache = trimmed || this.defaultCacheDir();
      cfg.cacheDir = cfg.pastaCache;
    }
  }

  _hasMountConfigChanged(snap, cfg) {
    const nextMode = cfg.modoMontagem || cfg.mountMode || 'auto';
    const nextLetter = cfg.letraPreferida || cfg.letter || 'T';
    return (cfg.cacheSizeGB || 10) !== snap.prevCacheGb
      || nextLetter !== snap.prevLetter
      || nextMode !== snap.prevMode;
  }

  async _applyCacheMigration(prevDir, nextDir) {
    await migrateCacheDirectory(prevDir, nextDir, this.deps.log);
    this.deps.getMounter().cacheDir = nextDir;
  }

  _canAutoMountNow() {
    const cfg = this.deps.getConfig();
    const status = this.deps.getStatus();
    if (this.deps.getVaultStatus() !== 'desbloqueado') return false;
    if (this.deps.getMounter().letter) return false;
    if (status === 'conectado') return true;
    return status === 'reconectando' && Boolean(cfg.session) && this.deps.hasApi();
  }

  async apply(options = {}) {
    const snap = this._snapshotMountState();
    const cfg = this.deps.getConfig();
    this._applyBasicFields(options, cfg);
    this._applyMountFields(options, cfg);
    this.deps.saveConfig(cfg);
    this.deps.emit();

    const nextCacheDir = cfg.pastaCache || cfg.cacheDir || snap.prevCacheDir;
    const cacheDirChanged = path.resolve(nextCacheDir) !== path.resolve(snap.prevCacheDir);
    const mountChanged = cacheDirChanged || this._hasMountConfigChanged(snap, cfg);

    if (snap.wasMounted && mountChanged) {
      await this.deps.unmount();
      if (cacheDirChanged) await this._applyCacheMigration(snap.prevCacheDir, nextCacheDir);
      await this.deps.mount(cfg.letter);
      return this.read();
    }

    if (cacheDirChanged) await this._applyCacheMigration(snap.prevCacheDir, nextCacheDir);

    if (!snap.prevAutoMount && cfg.autoMount === true && this._canAutoMountNow()) {
      await this.deps.startServer();
      await this.deps.mount(cfg.letter);
    }

    return this.read();
  }
}

module.exports = { OptionsManager, migrateCacheDirectory };
