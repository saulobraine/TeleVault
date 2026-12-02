'use strict';
// Mounts the local WebDAV server as a Windows drive letter via rclone + WinFsp
// (primary mode) or native Windows WebClient via `net use` (fallback).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const brand = require('./brand');

const MOUNT_TIMEOUT_MS = 180000;
const MOUNT_TIMEOUT_EMPTY_MS = 30000;
const WEBDAV_CACHE_DIR_RE = /^[:\uFF1A]webdav\{.+\}$/;
const DIRTY_META_RE = /"Dirty"\s*:\s*true/;

function isWinfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

// Never use fs.*Sync on mounted drive letters: this process serves those files,
// so a synchronous call deadlocks the event loop.
function driveExists(letter) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 3000);
    fs.promises.access(`${letter}:\\`).then(
      () => finish(true),
      (err) => finish(err.code !== 'ENOENT'),
    );
  });
}

async function listFreeLetters(skipLetter) {
  const letters = [];
  for (let code = 68; code <= 90; code++) {
    letters.push(String.fromCharCode(code));
  }
  const used = await Promise.all(letters.map((L) => (L === skipLetter ? true : driveExists(L))));
  return letters.filter((_, idx) => !used[idx]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clampTransfers(val) {
  if (val === undefined || val === null || val === '') return 4;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(10, n));
}

function hasDirtyMetaFile(dirPath) {
  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return false; }
  for (const ent of entries) {
    if (isEntryDirty(dirPath, ent)) return true;
  }
  return false;
}

function isEntryDirty(dirPath, ent) {
  const full = path.join(dirPath, ent.name);
  if (ent.isDirectory()) return hasDirtyMetaFile(full);
  if (!ent.isFile()) return false;
  try {
    const data = JSON.parse(fs.readFileSync(full, 'utf8'));
    return !!(data && data.Dirty === true);
  } catch {
    return false;
  }
}

function hasVfsMetaEntries(vfsMetaDir) {
  let dirs;
  try { dirs = fs.readdirSync(vfsMetaDir, { withFileTypes: true }); } catch { return false; }
  for (const ent of dirs) {
    if (hasNonEmptyCacheDir(vfsMetaDir, ent)) return true;
  }
  return false;
}

function hasNonEmptyCacheDir(vfsMetaDir, ent) {
  if (!ent.isDirectory() || !WEBDAV_CACHE_DIR_RE.test(ent.name)) return false;
  try {
    return fs.readdirSync(path.join(vfsMetaDir, ent.name)).length > 0;
  } catch {
    return false;
  }
}

async function readDirtyFlagAsync(filePath) {
  try {
    const txt = await fs.promises.readFile(filePath, 'utf8');
    return DIRTY_META_RE.test(txt) ? 1 : 0;
  } catch {
    return 0;
  }
}

async function countDirtyBatchAsync(files) {
  const counts = await Promise.all(files.map(readDirtyFlagAsync));
  let total = 0;
  for (const c of counts) total += c;
  return total;
}

async function collectTopCacheDirs(vfsMetaDir) {
  let entries;
  try { entries = await fs.promises.readdir(vfsMetaDir, { withFileTypes: true }); } catch { return []; }
  const dirs = [];
  for (const ent of entries) {
    if (ent.isDirectory() && WEBDAV_CACHE_DIR_RE.test(ent.name)) {
      dirs.push(path.join(vfsMetaDir, ent.name));
    }
  }
  return dirs;
}

async function countVfsMetaDirtyAsync(vfsMetaDir, { concurrency = 12, isCancelled } = {}) {
  const stack = await collectTopCacheDirs(vfsMetaDir);
  let dirty = 0;
  const files = [];
  while (stack.length > 0) {
    if (isCancelled && isCancelled()) return dirty;
    await enqueueDirEntries(stack.pop(), stack, files);
    dirty += await flushDirtyBatches(files, concurrency, false, isCancelled);
  }
  dirty += await flushDirtyBatches(files, concurrency, true, isCancelled);
  return dirty;
}

async function enqueueDirEntries(dir, stack, files) {
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { stack.push(full); continue; }
    if (ent.isFile()) files.push(full);
  }
}

async function flushDirtyBatches(files, concurrency, drainAll, isCancelled) {
  let dirty = 0;
  const threshold = drainAll ? 1 : concurrency;
  while (files.length >= threshold) {
    if (isCancelled && isCancelled()) return dirty;
    const batch = files.splice(0, concurrency);
    dirty += await countDirtyBatchAsync(batch);
  }
  return dirty;
}

function removeDirIfEmpty(dirPath) {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {}
}

function moveDirContentsNoOverwrite(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return 0;
  let entries;
  try { entries = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return 0; }
  let moved = 0;
  for (const ent of entries) {
    moved += moveEntryNoOverwrite(srcDir, dstDir, ent);
  }
  removeDirIfEmpty(srcDir);
  return moved;
}

function moveEntryNoOverwrite(srcDir, dstDir, ent) {
  const srcPath = path.join(srcDir, ent.name);
  const dstPath = path.join(dstDir, ent.name);
  if (ent.isDirectory()) {
    const count = moveDirContentsNoOverwrite(srcPath, dstPath);
    removeDirIfEmpty(srcPath);
    return count;
  }
  if (!ent.isFile() || fs.existsSync(dstPath)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  fs.renameSync(srcPath, dstPath);
  return 1;
}

function snapshotVfsMetaMtimes(vfsMetaDir) {
  const map = new Map();
  let entries;
  try { entries = fs.readdirSync(vfsMetaDir, { withFileTypes: true }); } catch { return map; }
  for (const ent of entries) {
    recordDirMtime(vfsMetaDir, ent, map);
  }
  return map;
}

function recordDirMtime(vfsMetaDir, ent, map) {
  if (!ent.isDirectory() || !WEBDAV_CACHE_DIR_RE.test(ent.name)) return;
  try {
    map.set(ent.name, fs.statSync(path.join(vfsMetaDir, ent.name)).mtimeMs);
  } catch {}
}

function migrateOrphanVfsCaches(cacheDir, activeDirName, log) {
  const migratedDirs = [];
  let movedFiles = 0;
  if (!cacheDir || !activeDirName) return { migratedDirs, movedFiles };
  const vfsMetaDir = path.join(cacheDir, 'vfsMeta');
  let entries;
  try { entries = fs.readdirSync(vfsMetaDir, { withFileTypes: true }); } catch { return { migratedDirs, movedFiles }; }
  for (const ent of entries) {
    const moved = migrateSingleOrphanDir(cacheDir, vfsMetaDir, activeDirName, ent, log);
    if (!moved) continue;
    migratedDirs.push(ent.name);
    movedFiles += moved.count;
  }
  return { migratedDirs, movedFiles };
}

function migrateSingleOrphanDir(cacheDir, vfsMetaDir, activeDirName, ent, log) {
  if (!ent.isDirectory() || ent.name === activeDirName || !WEBDAV_CACHE_DIR_RE.test(ent.name)) return null;
  const orphanMetaDir = path.join(vfsMetaDir, ent.name);
  if (!hasDirtyMetaFile(orphanMetaDir)) return null;
  const vfsDir = path.join(cacheDir, 'vfs');
  const movedVfs = moveDirContentsNoOverwrite(path.join(vfsDir, ent.name), path.join(vfsDir, activeDirName));
  const movedMeta = moveDirContentsNoOverwrite(orphanMetaDir, path.join(vfsMetaDir, activeDirName));
  const count = movedVfs + movedMeta;
  if (typeof log === 'function') log(`Cache VFS órfão ${ent.name} -> ${activeDirName}: ${count} arquivo(s) movido(s).`);
  return { count };
}

class DriveMounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this._migrating = false;
  }

  _ensureEmptyConfig() {
    const confPath = path.join(this.cacheDir, 'rclone-vazio.conf');
    if (!fs.existsSync(confPath)) fs.writeFileSync(confPath, '');
    return confPath;
  }

  hasRclone() {
    return fs.existsSync(this.rclonePath);
  }

  async mount({ letter, port, token, label, cacheSizeGB, transfers }) {
    const cleanLetter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(cleanLetter)) throw new Error(`A letra ${cleanLetter}: já está em uso. Escolha outra.`);
    if (this.hasRclone() && isWinfspInstalled()) {
      return this._mountRclone({ letter: cleanLetter, port, token, label, cacheSizeGB, transfers: clampTransfers(transfers) });
    }
    if (!isWinfspInstalled()) this.log('WinFsp não encontrado — usando modo nativo do Windows (limite de 50 MB por arquivo).');
    return this._mountNetUse({ letter: cleanLetter, port, token });
  }

  _buildRcloneArgs({ letter, port, token, label, cacheSizeGB, transfers }) {
    return [
      'mount', ':webdav:', `${letter}:`,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      '--webdav-pacer-min-sleep=0',
      '--vfs-cache-mode=full',
      `--vfs-cache-max-size=${cacheSizeGB || 10}G`,
      '--vfs-cache-max-age=168h',
      '--vfs-write-back=3s',
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--vfs-fast-fingerprint',
      '--buffer-size=1M',
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      `--transfers=${clampTransfers(transfers)}`,
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || brand.volumeLabel}`,
      '-o', `FileSystemName=${brand.fsName}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._ensureEmptyConfig()}`,
    ];
  }

  async _mountRclone(opts) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.log('Montando com rclone em', `${opts.letter}:`);
    const vfsMetaDir = path.join(this.cacheDir, 'vfsMeta');
    const beforeSnap = this._migrating ? null : snapshotVfsMetaMtimes(vfsMetaDir);
    const state = this._spawnRcloneProcess(this._buildRcloneArgs(opts));
    const mounted = await this._waitForMount(state, opts.letter, vfsMetaDir);
    if (mounted) return this._finalizeRcloneMount(opts, vfsMetaDir, beforeSnap);
    const p = this.proc;
    this.proc = null;
    await this._stopProc(p);
    this.mode = null;
    this.letter = null;
    throw new Error('Tempo esgotado esperando a unidade aparecer. ' + state.lastErr);
  }

  _spawnRcloneProcess(args) {
    const proc = spawn(this.rclonePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    const state = { proc, lastErr: '', exited: false, wakePoll: null };
    const onData = (chunk) => this._handleRcloneOutput(chunk, state);
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => this._handleRcloneExit(proc, code, state));
    return state;
  }

  _handleRcloneOutput(chunk, state) {
    for (const raw of chunk.toString().split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      state.lastErr = line;
      this.log('[rclone]', line);
      if (state.wakePoll && line.includes('The service rclone has been started')) {
        const wake = state.wakePoll;
        state.wakePoll = null;
        wake();
      }
    }
  }

  _handleRcloneExit(proc, code, state) {
    state.exited = true;
    if (state.wakePoll) {
      const wake = state.wakePoll;
      state.wakePoll = null;
      wake();
    }
    this.log(`rclone saiu com código ${code}${state.lastErr ? ` (${state.lastErr})` : ''}`);
    if (this.proc !== proc) return;
    this.proc = null;
    this.mode = null;
    this.letter = null;
    if (this.onUnexpectedExit) this.onUnexpectedExit(code);
  }

  async _waitForMount(state, letter, vfsMetaDir) {
    let deadline = Date.now() + MOUNT_TIMEOUT_EMPTY_MS;
    let extendedForBacklog = false;
    while (true) {
      if (state.exited) throw new Error('rclone não conseguiu montar: ' + state.lastErr);
      if (await driveExists(letter)) return true;
      if (Date.now() >= deadline) {
        const nextDeadline = this._tryExtendDeadline(extendedForBacklog, vfsMetaDir);
        if (!nextDeadline) return false;
        extendedForBacklog = true;
        deadline = nextDeadline;
      }
      await this._waitPollTick(state);
    }
  }

  _tryExtendDeadline(alreadyExtended, vfsMetaDir) {
    if (alreadyExtended) return 0;
    if (!this._migrating && !hasVfsMetaEntries(vfsMetaDir)) return 0;
    this.log(`Cache VFS populado: estendendo timeout de montagem para ${MOUNT_TIMEOUT_MS / 1000}s.`);
    return Date.now() + (MOUNT_TIMEOUT_MS - MOUNT_TIMEOUT_EMPTY_MS);
  }

  _waitPollTick(state) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { state.wakePoll = null; resolve(); }, 25);
      state.wakePoll = () => { clearTimeout(timer); resolve(); };
    });
  }

  async _finalizeRcloneMount(opts, vfsMetaDir, beforeSnap) {
    this.mode = 'rclone';
    this.letter = opts.letter;
    const activeDirName = this._detectOrphanMigrationTarget(vfsMetaDir, beforeSnap);
    if (!activeDirName) return { mode: 'rclone', letter: opts.letter };
    this._migrating = true;
    try {
      await this.unmount();
      const { movedFiles } = migrateOrphanVfsCaches(this.cacheDir, activeDirName, this.log);
      this.log(`Migração automática de cache VFS: ${movedFiles} arquivo(s) pendente(s) resgatado(s).`);
      return await this._mountRclone(opts);
    } finally {
      this._migrating = false;
    }
  }

  _detectOrphanMigrationTarget(vfsMetaDir, beforeSnap) {
    if (this._migrating || !beforeSnap) return null;
    const afterSnap = snapshotVfsMetaMtimes(vfsMetaDir);
    if (afterSnap.size <= 1) return null;
    const activeDirName = this._findNewestCacheDir(beforeSnap, afterSnap);
    if (!activeDirName) return null;
    const hasOrphan = [...afterSnap.keys()].some(
      (name) => name !== activeDirName && hasDirtyMetaFile(path.join(vfsMetaDir, name)),
    );
    return hasOrphan ? activeDirName : null;
  }

  _findNewestCacheDir(beforeSnap, afterSnap) {
    let activeDirName = null;
    let latestMtime = -1;
    for (const [name, mtime] of afterSnap.entries()) {
      const prev = beforeSnap.get(name);
      if ((prev === undefined || mtime > prev) && mtime >= latestMtime) {
        activeDirName = name;
        latestMtime = mtime;
      }
    }
    return activeDirName;
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout) + String(stderr) });
    }));
  }

  async _stopProc(proc) {
    if (!proc || proc.exitCode !== null) return;
    const exited = new Promise((res) => {
      if (proc.exitCode !== null) { res(); return; }
      proc.once('exit', res);
    });
    await this._run('taskkill', ['/PID', String(proc.pid), '/T']);
    if (await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) return;
    await this._run('taskkill', ['/PID', String(proc.pid), '/T', '/F']);
    await Promise.race([exited, sleep(3000)]);
  }

  async _mountNetUse({ letter, port, token }) {
    await this._run('sc', ['start', 'WebClient']);
    const url = token ? `http://127.0.0.1:${port}/${token}/` : `http://127.0.0.1:${port}/`;
    const res = await this._run('net', ['use', `${letter}:`, url, '/persistent:no']);
    const safeOut = token ? res.out.split(token).join('***') : res.out;
    if (!res.ok) throw new Error('Falha no modo nativo (net use): ' + safeOut.trim() + '\nInstale o WinFsp (winfsp.dev) para o modo completo.');
    this.mode = 'netuse';
    this.letter = letter;
    return { mode: 'netuse', letter };
  }

  async unmount() {
    const letter = this.letter;
    if (this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      await this._stopProc(proc);
    }
    this.mode = null;
    this.letter = null;
  }
}

module.exports = {
  DriveMounter,
  Mounter: DriveMounter,
  isWinfspInstalled,
  winfspInstalled: isWinfspInstalled,
  listFreeLetters,
  freeLetters: listFreeLetters,
  driveExists,
  clampTransfers,
  migrateOrphanVfsCaches,
  countVfsMetaDirtyAsync,
};
