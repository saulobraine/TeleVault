'use strict';
// Preloads Windows shell icons and thumbnails in an out-of-process PowerShell worker
// so shell calls never deadlock the Electron/WebDAV process serving the drive.
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const THUMBNAIL_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wma|pdf|docx?|xlsx?|pptx?|exe|epub|psd|svg)$/i;
const BATCH_SIZE = 40;
const STALL_TIMEOUT_MS = 3 * 60 * 1000;
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;

// ASCII-only script (PowerShell 5.1 reads .ps1 without BOM as ANSI).
const SHELL_SCRIPT = String.raw`param([string]$Lista)
$ErrorActionPreference = 'Continue'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class TvMini {
  [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int cx; public int cy; }
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm); }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppv);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
  static int Um(IShellItemImageFactory f, int tam, int flags) {
    IntPtr h; SIZE s = new SIZE(); s.cx = tam; s.cy = tam;
    int hr = f.GetImage(s, flags, out h);
    if (hr == 0 && h != IntPtr.Zero) DeleteObject(h);
    return hr;
  }
  public static int Gerar(string p) {
    object o = null;
    try {
      SHCreateItemFromParsingName(p, IntPtr.Zero, new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), out o);
      IShellItemImageFactory f = (IShellItemImageFactory)o;
      if (Um(f, 256, 0x18) == 0 && Um(f, 96, 0x18) == 0) return 1;
      int hr = Um(f, 256, 0);
      Um(f, 96, 0);
      Um(f, 32, 0);
      return hr == 0 ? 2 : hr;
    } catch (Exception e) { return Marshal.GetHRForException(e); }
    finally { if (o != null) Marshal.ReleaseComObject(o); }
  }
}
"@
$arqs = [IO.File]::ReadAllLines($Lista, [Text.Encoding]::UTF8)
for ($i = 0; $i -lt $arqs.Length; $i++) {
  [Console]::Out.WriteLine("A $i")
  [Console]::Out.Flush()
  $r = [TvMini]::Gerar($arqs[$i])
  [Console]::Out.WriteLine("R $i $r")
  [Console]::Out.Flush()
}
[Console]::Out.WriteLine("FIM")
`;

const itemCacheKey = (node) => `${node.path}|${node.mtime}|${node.size}`;

class ThumbnailGenerator {
  constructor({ dir, index, letra, letter, log, onChange, powershell }) {
    this.dir = dir;
    this.index = index;
    this.getLetter = letter || letra;
    this.log = log || (() => {});
    this.onChange = onChange || (() => {});
    this.psPath = powershell || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    this.storeFile = path.join(dir, 'miniaturas.json');
    this.completed = this._loadCompleted();
    this.priorityQueue = [];
    this.active = false;
    this.proc = null;
    this.currentPath = null;
    this._stats = { done: 0, total: 0 };
  }

  get atual() { return this.currentPath; }
  set atual(val) { this.currentPath = val; }

  _loadCompleted() {
    const map = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(this.storeFile, 'utf8'));
      const now = Date.now();
      for (const [k, ts] of Object.entries(raw)) {
        if (now - ts < CACHE_TTL_MS) map.set(k, ts);
      }
    } catch {}
    return map;
  }

  start(delayMs = 45000) {
    if (this.active) return;
    this.active = true;
    clearTimeout(this._startTimer);
    this._startTimer = setTimeout(() => this._runCycle(), delayMs);
    this._interval = setInterval(() => this._runCycle(), 10 * 60 * 1000);
  }

  stop() {
    this.active = false;
    clearTimeout(this._startTimer);
    clearTimeout(this._nextTimer);
    clearInterval(this._interval);
    this._killProcess();
    this._saveCompleted();
    this.onChange();
  }

  _killProcess() {
    const proc = this.proc;
    this.proc = null;
    if (!proc || !proc.pid) return;
    try { proc.kill(); } catch {}
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  }

  prioritize(files) {
    if (!this.active) return;
    const freshPaths = files
      .filter((n) => n.type === 'file' && THUMBNAIL_EXT_RE.test(n.path) && !this.completed.has(itemCacheKey(n)))
      .map((n) => n.path);
    if (!freshPaths.length) return;
    const seen = new Set(freshPaths);
    this.priorityQueue = freshPaths.concat(this.priorityQueue.filter((p) => !seen.has(p))).slice(0, 500);
    if (this.proc) return;
    clearTimeout(this._startTimer);
    this._startTimer = setTimeout(() => this._runCycle(), 3000);
  }

  _collectCandidates() {
    const all = this._listEligibleNodes();
    const pending = all.filter((n) => !this.completed.has(itemCacheKey(n)));
    this._stats = { done: all.length - pending.length, total: all.length };
    const byPath = new Map(pending.map((n) => [n.path, n]));
    const batch = this._takePriorityBatch(byPath);
    this.priorityQueue = this.priorityQueue.filter((p) => byPath.has(p));
    this._fillBatchByRecency(batch, byPath);
    return batch;
  }

  _listEligibleNodes() {
    const result = [];
    for (const node of this.index.nodes.values()) {
      if (node.type === 'file' && node.size > 0 && THUMBNAIL_EXT_RE.test(node.path)) {
        result.push(node);
      }
    }
    return result;
  }

  _takePriorityBatch(byPath) {
    const batch = [];
    for (const p of this.priorityQueue) {
      if (batch.length >= BATCH_SIZE) break;
      const node = byPath.get(p);
      if (!node) continue;
      batch.push(node);
      byPath.delete(p);
    }
    return batch;
  }

  _fillBatchByRecency(batch, byPath) {
    if (batch.length >= BATCH_SIZE) return;
    const remaining = [...byPath.values()].sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
    batch.push(...remaining.slice(0, BATCH_SIZE - batch.length));
  }

  async _runCycle() {
    if (!this.active || this.proc) return;
    const letter = this.getLetter();
    if (!letter) return;
    const batch = this._collectCandidates();
    this.onChange();
    if (!batch.length) return;
    const files = await this._writeWorkerFiles(letter, batch);
    if (!files) return;
    await this._executeWorker(files, batch);
    this._scheduleNextCycle();
  }

  async _writeWorkerFiles(letter, batch) {
    const listFile = path.join(this.dir, 'miniaturas-lista.txt');
    const scriptFile = path.join(this.dir, 'miniaturas.ps1');
    try {
      await fsp.writeFile(scriptFile, SHELL_SCRIPT, 'ascii');
      const lines = batch.map((n) => `${letter}:` + n.path.replace(/\//g, '\\')).join('\r\n');
      await fsp.writeFile(listFile, lines, 'utf8');
      return { listFile, scriptFile };
    } catch (err) {
      this.log('Miniaturas: não consegui preparar:', err.message);
      return null;
    }
  }

  async _executeWorker({ listFile, scriptFile }, batch) {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, '-Lista', listFile];
    const proc = spawn(this.psPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.proc = proc;
    try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    const state = { buf: '', lastAt: Date.now(), currentIdx: -1 };
    proc.stdout.on('data', (chunk) => this._handleStdout(chunk, state, batch));
    const watchdog = setInterval(() => this._checkStall(state, batch), 10000);
    proc.on('error', () => {});
    await new Promise((resolve) => proc.on('exit', resolve));
    clearInterval(watchdog);
    if (this.proc === proc) this.proc = null;
    this.currentPath = null;
    this._saveCompleted();
    this.onChange();
  }

  _handleStdout(chunk, state, batch) {
    state.lastAt = Date.now();
    state.buf += chunk.toString();
    let nl = state.buf.indexOf('\n');
    while (nl >= 0) {
      const line = state.buf.slice(0, nl).trim();
      state.buf = state.buf.slice(nl + 1);
      this._processWorkerLine(line, state, batch);
      nl = state.buf.indexOf('\n');
    }
  }

  _processWorkerLine(line, state, batch) {
    const activeMatch = /^A (\d+)/.exec(line);
    if (activeMatch) {
      state.currentIdx = Number(activeMatch[1]);
      this.currentPath = batch[state.currentIdx] ? batch[state.currentIdx].path : null;
      return;
    }
    const doneMatch = /^R (\d+)/.exec(line);
    if (!doneMatch) return;
    this._markCompleted(batch[Number(doneMatch[1])]);
    this.onChange();
  }

  _markCompleted(node) {
    if (!node) return;
    this.completed.set(itemCacheKey(node), Date.now());
    this._stats.done++;
  }

  _checkStall(state, batch) {
    if (Date.now() - state.lastAt <= STALL_TIMEOUT_MS) return;
    this.log('Miniaturas: arquivo demorou demais, pulando:', this.currentPath || '');
    this._markCompleted(batch[state.currentIdx]);
    this._killProcess();
  }

  _scheduleNextCycle() {
    if (!this.active || !this.getLetter()) return;
    clearTimeout(this._nextTimer);
    this._nextTimer = setTimeout(() => this._runCycle(), 1500);
  }

  _saveCompleted() {
    try { fs.writeFileSync(this.storeFile, JSON.stringify(Object.fromEntries(this.completed))); } catch {}
  }

  info() {
    return {
      ativo: this.active,
      rodando: !!this.proc,
      feitos: this._stats.done,
      total: this._stats.total,
      atual: this.currentPath,
    };
  }

  iniciar(delayMs) { return this.start(delayMs); }
  parar() { return this.stop(); }
  priorizar(files) { return this.prioritize(files); }
}

module.exports = {
  ThumbnailGenerator,
  Miniaturas: ThumbnailGenerator,
  THUMBNAIL_EXT_RE,
  EXT_MINIATURA: THUMBNAIL_EXT_RE,
};
