'use strict';
// Monta o servidor WebDAV local como letra de unidade.
// Modo principal: rclone + WinFsp (rápido, com cache, sem limite de tamanho).
// Modo reserva: cliente WebDAV nativo do Windows (net use) — limite de 50 MB por arquivo.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const brand = require('./brand');

function winfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  // Timeout => FALSO: um access que trava NÃO é prova de unidade montada/útil.
  const t = setTimeout(() => finish(false), 3000);
  fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
});

async function freeLetters(skip) {
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Timeout de montagem: com backlog VFS pendente o rclone precisa recarregar o
// cache antes de expor a letra, então damos folga; sem backlog, falha rápido.
const MOUNT_TIMEOUT_MS = 180000;
const MOUNT_TIMEOUT_VAZIO_MS = 30000;

function clampTransfers(val) {
  if (val === undefined || val === null || val === '') return 4;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(10, n));
}

const WEBDAV_CACHE_DIR_RE = /^[:\uFF1A]webdav\{.+\}$/;

function hasDirtyMetaFile(dirPath) {
  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return false; }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      if (hasDirtyMetaFile(full)) return true;
    } else if (ent.isFile()) {
      try {
        const data = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (data && data.Dirty === true) return true;
      } catch {}
    }
  }
  return false;
}

function hasVfsMetaEntries(vfsMetaDir) {
  let dirs;
  try { dirs = fs.readdirSync(vfsMetaDir, { withFileTypes: true }); } catch { return false; }
  for (const ent of dirs) {
    if (!ent.isDirectory() || !WEBDAV_CACHE_DIR_RE.test(ent.name)) continue;
    try {
      const inner = fs.readdirSync(path.join(vfsMetaDir, ent.name));
      if (inner.length > 0) return true;
    } catch {}
  }
  return false;
}

const DIRTY_META_RE = /"Dirty"\s*:\s*true/;

async function countVfsMetaDirtyAsync(vfsMetaDir, { concurrency = 12, isCancelled } = {}) {
  let topEntries;
  try { topEntries = await fs.promises.readdir(vfsMetaDir, { withFileTypes: true }); } catch { return 0; }
  const stack = [];
  for (const ent of topEntries) {
    if (ent.isDirectory() && WEBDAV_CACHE_DIR_RE.test(ent.name)) {
      stack.push(path.join(vfsMetaDir, ent.name));
    }
  }
  let dirty = 0;
  const files = [];
  while (stack.length > 0) {
    if (isCancelled && isCancelled()) return dirty;
    const dir = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) files.push(full);
    }
    while (files.length >= concurrency) {
      if (isCancelled && isCancelled()) return dirty;
      const batch = files.splice(0, concurrency);
      const results = await Promise.all(batch.map(async (f) => {
        try {
          const txt = await fs.promises.readFile(f, 'utf8');
          return DIRTY_META_RE.test(txt) ? 1 : 0;
        } catch { return 0; }
      }));
      for (const r of results) dirty += r;
    }
  }
  if (files.length > 0 && !(isCancelled && isCancelled())) {
    const results = await Promise.all(files.map(async (f) => {
      try {
        const txt = await fs.promises.readFile(f, 'utf8');
        return DIRTY_META_RE.test(txt) ? 1 : 0;
      } catch { return 0; }
    }));
    for (const r of results) dirty += r;
  }
  return dirty;
}

function moveDirContentsNoOverwrite(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return 0;
  let moved = 0;
  let entries;
  try { entries = fs.readdirSync(srcDir, { withFileTypes: true }); } catch { return 0; }
  for (const ent of entries) {
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      moved += moveDirContentsNoOverwrite(srcPath, dstPath);
      try {
        if (fs.readdirSync(srcPath).length === 0) fs.rmdirSync(srcPath);
      } catch {}
    } else if (ent.isFile()) {
      if (!fs.existsSync(dstPath)) {
        fs.mkdirSync(dstDir, { recursive: true });
        fs.renameSync(srcPath, dstPath);
        moved++;
      }
    }
  }
  try {
    if (fs.existsSync(srcDir) && fs.readdirSync(srcDir).length === 0) {
      fs.rmdirSync(srcDir);
    }
  } catch {}
  return moved;
}

function snapshotVfsMetaMtimes(vfsMetaDir) {
  const map = new Map();
  let entries;
  try { entries = fs.readdirSync(vfsMetaDir, { withFileTypes: true }); } catch { return map; }
  for (const ent of entries) {
    if (ent.isDirectory() && WEBDAV_CACHE_DIR_RE.test(ent.name)) {
      try {
        map.set(ent.name, fs.statSync(path.join(vfsMetaDir, ent.name)).mtimeMs);
      } catch {}
    }
  }
  return map;
}

function migrateOrphanVfsCaches(cacheDir, activeDirName, log) {
  const migratedDirs = [];
  let movedFiles = 0;
  if (!cacheDir || !activeDirName) return { migratedDirs, movedFiles };

  const vfsDir = path.join(cacheDir, 'vfs');
  const vfsMetaDir = path.join(cacheDir, 'vfsMeta');
  let entries;
  try { entries = fs.readdirSync(vfsMetaDir, { withFileTypes: true }); } catch { return { migratedDirs, movedFiles }; }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === activeDirName || !WEBDAV_CACHE_DIR_RE.test(ent.name)) continue;
    const orphanMetaDir = path.join(vfsMetaDir, ent.name);
    if (!hasDirtyMetaFile(orphanMetaDir)) continue;

    const orphanVfsDir = path.join(vfsDir, ent.name);
    const activeVfsDir = path.join(vfsDir, activeDirName);
    const activeMetaDir = path.join(vfsMetaDir, activeDirName);

    const movedVfs = moveDirContentsNoOverwrite(orphanVfsDir, activeVfsDir);
    const movedMeta = moveDirContentsNoOverwrite(orphanMetaDir, activeMetaDir);
    const totalMoved = movedVfs + movedMeta;
    migratedDirs.push(ent.name);
    movedFiles += totalMoved;
    if (typeof log === 'function') {
      log(`Cache VFS órfão ${ent.name} -> ${activeDirName}: ${totalMoved} arquivo(s) movido(s).`);
    }
  }

  return { migratedDirs, movedFiles };
}

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this._migrating = false;
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount({ letter, port, token, label, cacheSizeGB, transfers }) {
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) throw new Error(`A letra ${letter}: já está em uso. Escolha outra.`);
    const rclone = this.hasRclone();
    const winfsp = winfspInstalled();
    if (rclone && winfsp) return this._mountRclone({ letter, port, token, label, cacheSizeGB, transfers: clampTransfers(transfers) });
    if (!winfsp) this.log('WinFsp não encontrado — usando modo nativo do Windows (limite de 50 MB por arquivo).');
    return this._mountNetUse({ letter, port, token });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, transfers }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tCount = clampTransfers(transfers);
    const args = [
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
      `--transfers=${tCount}`,
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || brand.volumeLabel}`,
      '-o', `FileSystemName=${brand.fsName}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Montando com rclone em', `${letter}:`);
    const vfsMetaDir = path.join(this.cacheDir, 'vfsMeta');
    const beforeSnap = this._migrating ? null : snapshotVfsMetaMtimes(vfsMetaDir);
    // Não bloqueia o spawn do rclone lendo vfsMeta inteiro antes de iniciar;
    // só verifica backlog se o mount ultrapassar o timeout curto (30s).
    const proc = spawn(this.rclonePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let lastErr = '';
    let wakePoll = null;
    const onData = (d) => {
      for (const raw of d.toString().split(/\r?\n/)) {
        const s = raw.trim();
        if (!s) continue;
        lastErr = s;
        this.log('[rclone]', s);
        if (wakePoll && s.includes('The service rclone has been started')) {
          const w = wakePoll;
          wakePoll = null;
          w();
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => {
      exited = true;
      if (wakePoll) { const w = wakePoll; wakePoll = null; w(); }
      this.log(`rclone saiu com código ${code}${lastErr ? ` (${lastErr})` : ''}`);
      if (this.proc === proc) { this.proc = null; this.mode = null; this.letter = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); }
    });
    let deadline = Date.now() + MOUNT_TIMEOUT_VAZIO_MS;
    let extendedForBacklog = false;
    while (true) {
      if (exited) throw new Error('rclone não conseguiu montar: ' + lastErr);
      if (await driveExists(letter)) {
        this.mode = 'rclone';
        this.letter = letter;
        if (!this._migrating && beforeSnap) {
          const afterSnap = snapshotVfsMetaMtimes(vfsMetaDir);
          if (afterSnap.size > 1) {
            let activeDirName = null;
            let latestMtime = -1;
            for (const [name, mtime] of afterSnap.entries()) {
              const prev = beforeSnap.get(name);
              if ((prev === undefined || mtime > prev) && mtime >= latestMtime) {
                activeDirName = name;
                latestMtime = mtime;
              }
            }
            if (activeDirName) {
              const hasOrphanDirty = [...afterSnap.keys()].some(
                (name) => name !== activeDirName && hasDirtyMetaFile(path.join(vfsMetaDir, name)),
              );
              if (hasOrphanDirty) {
                this._migrating = true;
                try {
                  await this.unmount();
                  const { movedFiles } = migrateOrphanVfsCaches(this.cacheDir, activeDirName, this.log);
                  this.log(`Migração automática de cache VFS: ${movedFiles} arquivo(s) pendente(s) resgatado(s).`);
                  return await this._mountRclone({ letter, port, token, label, cacheSizeGB, transfers });
                } finally {
                  this._migrating = false;
                }
              }
            }
          }
        }
        return { mode: 'rclone', letter };
      }
      if (Date.now() >= deadline) {
        if (!extendedForBacklog && (this._migrating || hasVfsMetaEntries(vfsMetaDir))) {
          extendedForBacklog = true;
          deadline = Date.now() + (MOUNT_TIMEOUT_MS - MOUNT_TIMEOUT_VAZIO_MS);
          this.log(`Cache VFS populado: estendendo timeout de montagem para ${MOUNT_TIMEOUT_MS / 1000}s.`);
        } else {
          break;
        }
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => { wakePoll = null; resolve(); }, 25);
        wakePoll = () => { clearTimeout(timer); resolve(); };
      });
    }
    // Encerramento GRACIOSO: taskkill /F no meio da escrita é o que corrompe o
    // metadata do VFS. Fecha sem forçar e espera sair; /F só como último recurso.
    const p = this.proc;
    this.proc = null;
    await this._stopProc(p);
    this.mode = null; this.letter = null;
    throw new Error('Tempo esgotado esperando a unidade aparecer. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  async _stopProc(p) {
    if (!p || p.exitCode !== null) return;
    const exited = new Promise((res) => { if (p.exitCode !== null) res(); else p.once('exit', res); });
    // 1) gracioso: sem /F, deixa o rclone finalizar e gravar o metadata.
    await this._run('taskkill', ['/PID', String(p.pid), '/T']);
    if (await Promise.race([exited.then(() => true), sleep(5000).then(() => false)])) return;
    // 2) último recurso: forçado.
    await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    await Promise.race([exited, sleep(3000)]);
  }

  async _mountNetUse({ letter, port, token }) {
    await this._run('sc', ['start', 'WebClient']);
    const url = token ? `http://127.0.0.1:${port}/${token}/` : `http://127.0.0.1:${port}/`;
    const r = await this._run('net', ['use', `${letter}:`, url, '/persistent:no']);
    const out = token ? r.out.split(token).join('***') : r.out;
    if (!r.ok) throw new Error('Falha no modo nativo (net use): ' + out.trim() + '\nInstale o WinFsp (winfsp.dev) para o modo completo.');
    this.mode = 'netuse'; this.letter = letter;
    return { mode: 'netuse', letter };
  }

  async unmount() {
    const letter = this.letter;
    if (this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      await this._stopProc(p);
    }
    this.mode = null; this.letter = null;
  }
}

module.exports = { Mounter, winfspInstalled, freeLetters, driveExists, clampTransfers, migrateOrphanVfsCaches, countVfsMetaDirtyAsync };
