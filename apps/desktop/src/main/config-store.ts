'use strict';
// Persistent config store (JSON file) with atomic writes.
import fs = require('node:fs');
import path = require('node:path');
import { app } from 'electron';

export interface ConfigStore {
  file: string;
  data: Record<string, unknown>;
}

export function loadConfig(file: string): ConfigStore {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { file, data: data || {} };
  } catch {
    return { file, data: {} };
  }
}

export function saveConfig(store: ConfigStore): void {
  fs.mkdirSync(path.dirname(store.file), { recursive: true });
  const tmp = store.file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store.data, null, 2));
  fs.renameSync(tmp, store.file);
}

export function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'config.json');
}

export function createConfigStore(): ConfigStore {
  const file = getConfigPath();
  return loadConfig(file);
}