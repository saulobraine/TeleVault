'use strict';
// Global error handlers and crash reporting.
import { dialog, app } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import brand = require('../brand');

let activeLog: ((line: string) => void) | null = null;
let activeCrashDir = '';
let handlersInstalled = false;

function handleUncaughtException(err: Error): void {
  const msg = `[CRASH] ${err.stack || err.message}`;
  activeLog?.(msg);
  writeCrashReport(msg, activeCrashDir);
  dialog.showErrorBox(`${brand.appName} - Erro Crítico`, 'Ocorreu um erro inesperado. O aplicativo será reiniciado.');
  app.relaunch();
  app.exit(1);
}

function handleUnhandledRejection(reason: unknown): void {
  const msg = `[UNHANDLED REJECTION] ${reason instanceof Error ? reason.stack : String(reason)}`;
  activeLog?.(msg);
  writeCrashReport(msg, activeCrashDir);
}

export function setupCrashGuard(
  log: (line: string) => void,
  crashDir: string = join(app.getPath('userData'), 'crash-reports'),
): void {
  // The crash guard is process-wide. Bootstrap probes and controlled restarts
  // may construct more than one ApplicationBootstrap in the same process;
  // refresh its sinks without stacking duplicate process listeners.
  activeLog = log;
  activeCrashDir = crashDir;
  if (handlersInstalled) return;

  process.on('uncaughtException', handleUncaughtException);
  process.on('unhandledRejection', handleUnhandledRejection);
  handlersInstalled = true;
}

function writeCrashReport(content: string, crashDir: string): void {
  try {
    require('node:fs').mkdirSync(crashDir, { recursive: true });
    const file = join(crashDir, `crash-${Date.now()}.log`);
    writeFileSync(file, content, 'utf8');
  } catch {}
}
