'use strict';

import { app, BrowserWindow } from 'electron';
import { Worker } from 'node:worker_threads';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { probeCloudFilesAncestorAsync } from './electron-user-data';
import { runStartupDiagnostic } from './startup-diagnostic';
import type { DiagnosticDisplayStatus, DiagnosticSafety } from './startup-diagnostic';

const DIAGNOSTIC_HTML = path.join(__dirname, '..', '..', 'renderer', 'startup-diagnostic.html');
const READY_MARKER = 'TELEVAULT_DIAGNOSTIC_RENDERER_READY';
const DIAGNOSTIC_TIMEOUT_MS = 15_000;

async function createIsolatedUserData(): Promise<{ path: string; log: (line: string) => void; cleanup: () => void }> {
  const tempRoot = os.tmpdir();
  if (await probeCloudFilesAncestorAsync(tempRoot) !== 'safe-local') throw new Error('Temporary root is not proven local');
  const profilePath = await fs.promises.mkdtemp(path.join(tempRoot, 'televault-startup-diagnostic-'));
  if (await probeCloudFilesAncestorAsync(profilePath) !== 'safe-local') {
    await fs.promises.rm(profilePath, { recursive: true, force: true });
    throw new Error('Isolated profile is not proven local');
  }
  const logPath = path.join(profilePath, 'diagnostic.log');
  return {
    path: profilePath,
    log: (line) => {
      // The diagnostic contract allows only redacted stage/status lines here.
      try { fs.appendFileSync(logPath, `${line.replace(/[\r\n]/g, ' ').slice(0, 320)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch {}
    },
    cleanup: () => {}, // Keep the isolated report available for local inspection.
  };
}

function probeSourceProfile(sourceProfile: string): Promise<DiagnosticDisplayStatus> {
  return new Promise((resolve) => {
    const worker = new Worker(path.join(__dirname, 'startup-diagnostic-profile-worker.js'), { workerData: { sourceProfile } });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (status: DiagnosticDisplayStatus): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(status);
      void worker.terminate().catch(() => {});
    };
    timer = setTimeout(() => finish({ sourceProfile: 'blocked-unknown' }), DIAGNOSTIC_TIMEOUT_MS);
    timer.unref?.();
    worker.once('message', (value: DiagnosticDisplayStatus) => {
      const allowed = new Set(['not-selected', 'blocked-cloud-files', 'blocked-unknown', 'safe-no-config', 'safe-config']);
      finish(value && allowed.has(value.sourceProfile) ? value : { sourceProfile: 'blocked-unknown' });
    });
    worker.once('error', () => finish({ sourceProfile: 'blocked-unknown' }));
    worker.once('exit', (code) => { if (code !== 0) finish({ sourceProfile: 'blocked-unknown' }); });
  });
}

function createDiagnosticWindow(onMilestone: (stage: string, elapsedMs: number) => void, now: () => number) {
  const window = new BrowserWindow({
    width: 760,
    height: 470,
    minWidth: 620,
    minHeight: 400,
    show: false,
    backgroundColor: '#0f141b',
    title: 'TeleVault — diagnóstico de inicialização',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const startedAt = now();
  let readyToShowMs = -1;
  let didFinishLoadMs = -1;
  let rendererReadyMs = -1;
  let readyResolve!: () => void;
  let finishResolve!: () => void;
  let rendererResolve!: () => void;
  const readyPromise = new Promise<void>((resolve) => { readyResolve = resolve; });
  const finishPromise = new Promise<void>((resolve) => { finishResolve = resolve; });
  const rendererPromise = new Promise<void>((resolve) => { rendererResolve = resolve; });

  window.once('ready-to-show', () => {
    readyToShowMs = now() - startedAt;
    onMilestone('window-ready-to-show', readyToShowMs);
    window.show();
    readyResolve();
  });
  window.webContents.once('did-finish-load', () => {
    didFinishLoadMs = now() - startedAt;
    onMilestone('window-did-finish-load', didFinishLoadMs);
    finishResolve();
  });
  window.webContents.on('console-message', (_event, _level, message) => {
    if (message !== READY_MARKER || rendererReadyMs >= 0) return;
    rendererReadyMs = now() - startedAt;
    onMilestone('renderer-ready', rendererReadyMs);
    rendererResolve();
  });

  return {
    async load(): Promise<void> {
      let resolveLoadTimeout!: (timedOut: boolean) => void;
      const loadTimeout = new Promise<boolean>((resolve) => { resolveLoadTimeout = resolve; });
      const timeout = setTimeout(() => {
        resolveLoadTimeout(false);
        const elapsed = now() - startedAt;
        if (readyToShowMs < 0) {
          readyToShowMs = elapsed;
          onMilestone('window-ready-to-show-timeout', elapsed);
          if (!window.isDestroyed()) window.show();
          readyResolve();
        }
        if (didFinishLoadMs < 0) { onMilestone('window-did-finish-load-timeout', elapsed); finishResolve(); }
        if (rendererReadyMs < 0) { onMilestone('renderer-ready-timeout', elapsed); rendererResolve(); }
      }, DIAGNOSTIC_TIMEOUT_MS);
      timeout.unref?.();
      try {
        const loaded = await Promise.race([
          window.loadFile(DIAGNOSTIC_HTML).then(() => true, () => false),
          loadTimeout,
        ]);
        if (!loaded) {
          const elapsed = now() - startedAt;
          onMilestone('diagnostic-load-failed-or-timeout', elapsed);
          if (readyToShowMs < 0) {
            readyToShowMs = elapsed;
            if (!window.isDestroyed()) window.show();
            readyResolve();
          }
          if (didFinishLoadMs < 0) finishResolve();
          if (rendererReadyMs < 0) rendererResolve();
        }
        await Promise.all([readyPromise, finishPromise, rendererPromise]);
      } finally {
        clearTimeout(timeout);
      }
    },
    async showStatus(status: DiagnosticDisplayStatus): Promise<void> {
      if (window.isDestroyed()) return;
      await window.webContents.executeJavaScript(`window.setDiagnosticStatus(${JSON.stringify(status)})`, true).catch(() => {});
    },
  };
}

export async function startElectronStartupDiagnostic(sourceProfile?: string): Promise<void> {
  const now = () => Number(process.hrtime.bigint()) / 1_000_000;
  await runStartupDiagnostic({
    app,
    createIsolatedUserData,
    probeIsolatedPath: (profilePath): Promise<DiagnosticSafety> => probeCloudFilesAncestorAsync(profilePath),
    probeSourceProfile,
    createWindow: (onMilestone) => createDiagnosticWindow(onMilestone, now),
    now,
  }, sourceProfile);
}
