'use strict';
// Thin entry point: enforces single-instance, then wires the application.

import { app } from 'electron';
import { Engine } from './src/engine';
import { ApplicationBootstrap } from './src/main/application-bootstrap';

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

new ApplicationBootstrap(__dirname, Engine).start();