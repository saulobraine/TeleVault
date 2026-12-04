'use strict';
// WinFsp detection.
import fs = require('node:fs');

const WINFSP_DLLS = [
  'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
  'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
];

export function isWinfspInstalled(): boolean {
  return WINFSP_DLLS.some((p) => fs.existsSync(p));
}