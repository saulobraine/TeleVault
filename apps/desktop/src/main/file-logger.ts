'use strict';
// Rotating file logger for main process.
import fs = require('node:fs');
import path = require('node:path');
import { app } from 'electron';

const MAX_LINES = 5000;
const MAX_FILES = 3;

export class FileLogger {
  private file: string;
  private buffer: string[] = [];

  /**
   * @param prefix log file basename
   * @param logDir explicit directory (portable builds keep data beside the exe,
   *               so diagnostics must not be split off into %APPDATA%)
   */
  constructor(prefix = 'main', logDir: string = path.join(app.getPath('userData'), 'logs')) {
    fs.mkdirSync(logDir, { recursive: true });
    this.file = path.join(logDir, `${prefix}.log`);
    this.rotate();
  }

  log(line: string): void {
    this.buffer.push(line);
    if (this.buffer.length >= 100) this.flush();
  }

  flush(): void {
    if (!this.buffer.length) return;
    try {
      fs.appendFileSync(this.file, this.buffer.join('\n') + '\n');
      this.buffer = [];
      this.rotate();
    } catch {}
  }

  private rotate(): void {
    try {
      const stats = fs.statSync(this.file);
      const lines = fs.readFileSync(this.file, 'utf8').split('\n').length;
      if (lines > MAX_LINES) {
        for (let i = MAX_FILES - 1; i >= 1; i--) {
          const src = this.file + (i === 1 ? '' : `.${i}`);
          const dst = this.file + `.${i + 1}`;
          if (fs.existsSync(src)) fs.renameSync(src, dst);
        }
        fs.renameSync(this.file, this.file + '.1');
      }
    } catch {}
  }
}