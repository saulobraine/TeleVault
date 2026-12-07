'use strict';
// Thin entry point: enforces single-instance, then wires the application.

import { app } from 'electron';
import { Engine } from './src/engine';
import { ApplicationBootstrap } from './src/main/application-bootstrap';
import { configureElectronUserData } from './src/main/electron-user-data';

// Chromium's singleton lock is created under userData. Keep it out of a stale
// Cloud Files root before asking Electron for the single-instance lock.
if (!process.argv.includes('--probe-upload')) {
  const userData = configureElectronUserData({ app });
  if (userData.redirected) process.env.TELEVAULT_LEGACY_USER_DATA_DIR = userData.originalPath;
}

// `--probe-upload` runs a connectivity/throughput probe against the saved
// session and exits. It runs BEFORE the single-instance lock on purpose: the
// running app holds that lock, and a probe must still be able to start.
// It exists because DPAPI only decrypts inside this exact app identity, so a
// plain Node script cannot read the stored session.
function bootstrapMain(): void {
  if (process.argv.includes('--probe-upload')) {
    require('./scripts/flood-probe').run();
    return;
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
    return;
  }
  new ApplicationBootstrap(__dirname, Engine).start();
}

bootstrapMain();
