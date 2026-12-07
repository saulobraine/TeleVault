'use strict';
// Thin entry point: enforces single-instance, then wires the application.

import { app } from 'electron';
import * as os from 'node:os';
import * as path from 'node:path';
import { Engine } from './src/engine';
import { ApplicationBootstrap } from './src/main/application-bootstrap';
import { configureElectronUserData } from './src/main/electron-user-data';
import { createBoundedStartupFallback, logStartupEvent, measureStartupSync, monotonicNowMs } from './src/main/startup-timing';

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
    onTiming: (stage, event, durationMs, error) => {
      const eventStartedAt = monotonicNowMs() - durationMs;
      logStartupEvent(startupLog, stage, event, eventStartedAt, event === 'error' && error ? 'errorName=Error' : '');
    },
  }));
  if (userData.redirected) process.env.TELEVAULT_LEGACY_USER_DATA_DIR = userData.originalPath;
}

// `--probe-upload` runs a connectivity/throughput probe against the saved
// session and exits. It runs BEFORE the single-instance lock on purpose: the
// running app holds that lock, and a probe must still be able to start.
// It exists because DPAPI only decrypts inside this exact app identity, so a
// plain Node script cannot read the stored session.
function bootstrapMain(): void {
  if (process.argv.includes('--probe-upload')) {
    // This mode intentionally skips normal startup logging; remove its one entrypoint record.
    startupFallback.clear();
    require('./scripts/flood-probe').run();
    return;
  }
  const hasLock = measureStartupSync('single-instance-lock', startupLog, () => app.requestSingleInstanceLock());
  logStartupEvent(startupLog, 'entrypoint', 'end', entrypointStartedAt);
  if (!hasLock) {
    // Keep this process's useful diagnostics, but don't leave the temp fallback behind.
    try {
      startupFallback.archiveAndClear(path.join(
        app.getPath('userData'),
        'logs',
        `startup-lock-${process.pid}.log`,
      ));
    } catch {
      // Retain the temp fallback if Electron cannot provide the profile path.
    }
    app.quit();
    process.exit(0);
    return;
  }
  const bootstrap = new ApplicationBootstrap(__dirname, Engine, earlyStartupLogs, startupFallback.clear, startupFallback.log);
  void bootstrap.start();
}

bootstrapMain();
