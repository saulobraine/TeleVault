'use strict';
// Pure BrowserWindow options builder: no Electron import, so the window contract
// (frameless custom titlebar, no native menu) is testable without a real app.

/** Paths the window needs; kept as a value object so callers cannot mutate options. */
export interface WindowPaths {
  icon: string;
  preload: string;
}

export interface WindowOptions {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  icon: string;
  show: boolean;
  frame: boolean;
  titleBarStyle?: 'hiddenInset';
  autoHideMenuBar: boolean;
  webPreferences: {
    preload: string;
    contextIsolation: boolean;
    sandbox: boolean;
    nodeIntegration: boolean;
    spellcheck: boolean;
  };
}

/**
 * The renderer draws its own titlebar (`<header class="titlebar">`), so the
 * native frame must never appear above it. Windows gets `frame: false` and no
 * `titleBarStyle` — passing `'default'` there restores the OS frame. Linux
 * keeps `hiddenInset` for native traffic lights, which still needs frameless.
 */
export function buildWindowOptions(paths: WindowPaths, platform: NodeJS.Platform = process.platform): WindowOptions {
  const options: WindowOptions = {
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    icon: paths.icon,
    show: false,
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: paths.preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  };
  if (platform === 'linux') options.titleBarStyle = 'hiddenInset';
  return options;
}
