'use strict';
// Thin entry point: enforces single-instance, then wires the application.

import { app } from 'electron';
import { Engine } from './src/engine';
import { ApplicationBootstrap } from './src/main/application-bootstrap';

// `--probe-upload` runs a connectivity/throughput probe against the saved
// session and exits. It runs BEFORE the single-instance lock on purpose: the
// running app holds that lock, and a probe must still be able to start.
// It exists because DPAPI only decrypts inside this exact app identity, so a
// plain Node script cannot read the stored session.
if (process.argv.includes('--probe-upload')) {
  require('./scripts/flood-probe').run();
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
} else {
  new ApplicationBootstrap(__dirname, Engine).start();
}
