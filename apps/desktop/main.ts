'use strict';
// The opt-in diagnostics branch runs before the normal userData/Engine bootstrap.

import { app, dialog } from 'electron';
import { startElectronStartupDiagnostic } from './src/main/startup-diagnostic-electron';

if (process.argv.includes('--startup-diagnostic')) {
  void startElectronStartupDiagnostic(process.env.TELEVAULT_DIAGNOSTIC_SOURCE_PROFILE).catch(() => {
    app.quit();
  });
} else if (process.argv.includes('--sync-preview-only')) {
  // This branch intentionally precedes profile selection, Engine construction, and resume().
  const { startElectronSyncPreviewOnly } = require('./src/main/sync-preview-only') as typeof import('./src/main/sync-preview-only');
  void startElectronSyncPreviewOnly(process.env.TELEVAULT_SYNC_PREVIEW_SOURCE_PROFILE).catch(() => {
    app.quit();
  });
} else if (process.argv.includes('--profile-read-only')) {
  // Minimal read-only profile-reader mode for the headless CLI: isolated userData, no
  // Engine/bootstrap/resume/mount/CFAPI, decrypt via safeStorage after ready, JSON stdout.
  const { startElectronProfileRead } = require('./src/main/profile-read-electron') as typeof import('./src/main/profile-read-electron');
  void startElectronProfileRead(process.env.TELEVAULT_PROFILE_READ_SOURCE).catch(() => {
    app.quit();
  });
} else {
  void bootstrapNormalApp().catch(() => app.quit());
}

async function bootstrapNormalApp(): Promise<void> {
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const { Engine } = require('./src/engine') as typeof import('./src/engine');
  const { ApplicationBootstrap } = require('./src/main/application-bootstrap') as typeof import('./src/main/application-bootstrap');
  const { configureElectronUserDataAsync } = require('./src/main/electron-user-data') as typeof import('./src/main/electron-user-data');
  const { resolveDataDir } = require('./src/main/bootstrap-paths') as typeof import('./src/main/bootstrap-paths');
  const { createBoundedStartupFallback, logStartupEvent, measureStartupSync, monotonicNowMs } =
    require('./src/main/startup-timing') as typeof import('./src/main/startup-timing');

  const earlyStartupLogs: string[] = [];
  const startupFallback = createBoundedStartupFallback(path.join(os.tmpdir(), `televault-startup-diagnostics-${process.pid}.log`));
  const startupLog = (line: string): void => {
    earlyStartupLogs.push(line);
    startupFallback.log(line);
  };
  const entrypointStartedAt = monotonicNowMs();
  logStartupEvent(startupLog, 'entrypoint', 'start', entrypointStartedAt);

  // Chromium's singleton lock is created under userData. Keep it out of a stale
  // Cloud Files root before asking Electron for the single-instance lock.
  if (!process.argv.includes('--probe-upload')) {
    const userDataStartedAt = monotonicNowMs();
    logStartupEvent(startupLog, 'electron-user-data-configure', 'start', userDataStartedAt);
    let userData: Awaited<ReturnType<typeof configureElectronUserDataAsync>>;
    try {
      const originalUserDataPath = app.getPath('userData');
      userData = await configureElectronUserDataAsync({
        app,
        additionalSourcePaths: [resolveDataDir(originalUserDataPath)],
        onTiming: (stage: string, event: 'start' | 'end' | 'error', durationMs: number, error?: unknown) => {
          const eventStartedAt = monotonicNowMs() - durationMs;
          logStartupEvent(startupLog, stage, event, eventStartedAt, event === 'error' && error ? 'errorName=Error' : '');
        },
      });
    } catch {
      logStartupEvent(startupLog, 'electron-user-data-configure', 'error', userDataStartedAt, 'errorName=SafeProfileUnavailable');
      startupFallback.log('[startup] Não foi possível confirmar um perfil local seguro. O perfil antigo foi preservado; nenhum conteúdo foi aberto ou copiado.');
      dialog.showErrorBox(
        'Perfil do TeleVault preservado',
        'Não foi possível confirmar um local seguro para iniciar o perfil. O perfil antigo foi preservado sem leitura ou cópia. Tente novamente mais tarde ou procure suporte para recuperação manual.',
      );
      app.quit();
      return;
    }
    logStartupEvent(startupLog, 'electron-user-data-configure', 'end', userDataStartedAt);
    startupLog(`[startup] profile-selector source=${userData.sourceSafety} data=${userData.additionalSourceSafety[0] || 'not-checked'} decision=${userData.redirected ? 'fallback' : 'reuse-source'}`);
    if (userData.redirected) process.env.TELEVAULT_LEGACY_USER_DATA_DIR = userData.originalPath;
  }

  function bootstrapMain(): void {
    if (process.argv.includes('--probe-upload')) {
      startupFallback.clear();
      require('./scripts/flood-probe').run();
      return;
    }
    const { acquireGlobalInstanceLock } =
      require('./src/main/global-instance-lock') as typeof import('./src/main/global-instance-lock');

    let pendingSecondInstanceFocus = false;
    let secondInstanceFocusHandler: (() => void) | null = null;
    const onSecondInstance = (): void => {
      if (secondInstanceFocusHandler) {
        secondInstanceFocusHandler();
        return;
      }
      pendingSecondInstanceFocus = true;
    };

    const hasLock = measureStartupSync('single-instance-lock', startupLog, () => app.requestSingleInstanceLock());
    if (hasLock) {
      app.on('second-instance', onSecondInstance);
    }
    if (!hasLock) {
      logStartupEvent(startupLog, 'entrypoint', 'end', entrypointStartedAt);
      try {
        const fs = require('node:fs') as typeof import('node:fs');
        const latestLockPath = path.join(
          app.getPath('userData'),
          'logs',
          'startup-lock-latest.log',
        );
        try { fs.rmSync(latestLockPath, { force: true }); } catch { /* best-effort overwrite */ }
        startupFallback.archiveAndClear(latestLockPath);
      } catch {
        // Retain the fallback diagnostics if Electron cannot provide the profile path.
      }
      app.quit();
      process.exit(0);
      return;
    }

    const globalLock = measureStartupSync('global-instance-lock', startupLog, () => acquireGlobalInstanceLock());
    logStartupEvent(startupLog, 'entrypoint', 'end', entrypointStartedAt);
    if (!globalLock.acquired) {
      startupLog(`[startup] global-instance-lock denied holderPid=${globalLock.holderPid ?? 'unknown'}`);
      try {
        startupFallback.archiveAndClear(path.join(
          app.getPath('userData'),
          'logs',
          `startup-global-lock-${process.pid}.log`,
        ));
      } catch {
        // Retain the fallback diagnostics if Electron cannot provide the profile path.
      }
      app.quit();
      process.exit(0);
      return;
    }

    const bootstrap = new ApplicationBootstrap(
      __dirname,
      Engine,
      earlyStartupLogs,
      startupFallback.clear,
      startupFallback.log,
      (handler: () => void) => {
        secondInstanceFocusHandler = handler;
        if (!pendingSecondInstanceFocus) return;
        pendingSecondInstanceFocus = false;
        handler();
      },
    );
    void bootstrap.start();
  }

  bootstrapMain();
}
