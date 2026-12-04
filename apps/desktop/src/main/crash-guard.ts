'use strict';
// Global error handlers and crash reporting.
import { dialog, app } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import brand = require('../brand');

export function setupCrashGuard(
  log: (line: string) => void,
  crashDir: string = join(app.getPath('userData'), 'crash-reports'),
): void {
  process.on('uncaughtException', (err) => {
    const msg = `[CRASH] ${err.stack || err.message}`;
    log(msg);
    writeCrashReport(msg, crashDir);
    dialog.showErrorBox(`${brand.appName} - Erro Crítico`, 'Ocorreu um erro inesperado. O aplicativo será reiniciado.');
    app.relaunch();
    app.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    const msg = `[UNHANDLED REJECTION] ${reason instanceof Error ? reason.stack : String(reason)}`;
    log(msg);
    writeCrashReport(msg, crashDir);
  });
}

function writeCrashReport(content: string, crashDir: string): void {
  try {
    require('node:fs').mkdirSync(crashDir, { recursive: true });
    const file = join(crashDir, `crash-${Date.now()}.log`);
    writeFileSync(file, content, 'utf8');
  } catch {}
}