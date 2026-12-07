'use strict';
// The opt-in diagnostics branch runs before the normal userData/Engine bootstrap.

import { app } from 'electron';
import { startElectronStartupDiagnostic } from './src/main/startup-diagnostic-electron';

if (process.argv.includes('--startup-diagnostic')) {
  void startElectronStartupDiagnostic(process.env.TELEVAULT_DIAGNOSTIC_SOURCE_PROFILE).catch(() => {
    app.quit();
  });
} else {
  bootstrapNormalApp();
}

function bootstrapNormalApp(): void {
  const os = require('node:os') as typeof import('node:os');
  const path = require('node:path') as typeof import('node:path');
  const { Engine } = require('./src/engine') as typeof import('./src/engine');
  const { ApplicationBootstrap } = require('./src/main/application-bootstrap') as typeof import('./src/main/application-bootstrap');
  const { configureElectronUserData } = require('./src/main/electron-user-data') as typeof import('./src/main/electron-user-data');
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
    const userData = measureStartupSync('electron-user-data-configure', startupLog, () => configureElectronUserData({
      app,
      onTiming: (stage: string, event: 'start' | 'end' | 'error', durationMs: number, error?: unknown) => {
        const eventStartedAt = monotonicNowMs() - durationMs;
        logStartupEvent(startupLog, stage, event, eventStartedAt, event === 'error' && error ? 'errorName=Error' : '');
      },
    }));
    if (userData.redirected) process.env.TELEVAULT_LEGACY_USER_DATA_DIR = userData.originalPath;
  }

  function bootstrapMain(): void {
    if (process.argv.includes('--probe-upload')) {
      startupFallback.clear();
      require('./scripts/flood-probe').run();
      return;
    }
    const hasLock = measureStartupSync('single-instance-lock', startupLog, () => app.requestSingleInstanceLock());
    logStartupEvent(startupLog, 'entrypoint', 'end', entrypointStartedAt);
    if (!hasLock) {
      try {
        startupFallback.archiveAndClear(path.join(
          app.getPath('userData'),
          'logs',
          `startup-lock-${process.pid}.log`,
        ));
      } catch {
        // Retain the fallback diagnostics if Electron cannot provide the profile path.
      }
      app.quit();
      process.exit(0);
      return;
    }
    const bootstrap = new ApplicationBootstrap(__dirname, Engine, earlyStartupLogs, startupFallback.clear, startupFallback.log);
    void bootstrap.start();
  }

  bootstrapMain();
}
