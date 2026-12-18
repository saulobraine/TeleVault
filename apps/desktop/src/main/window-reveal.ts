'use strict';

export interface RevealableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  once(event: string, listener: () => void): void;
  on(event: string, listener: () => void): void;
  webContents?: {
    once(event: string, listener: () => void): void;
  };
}

export interface QuitLifecycleState {
  isQuitting: boolean;
  cleanupDone: boolean;
}

export interface PreventableQuitEvent {
  preventDefault(): void;
}

/** Restores, shows, and focuses the main window, recreating it if destroyed or missing. */
export function revealWindow<T extends RevealableWindow>(
  getWindow: () => T | null,
  createWindow: () => T | null,
): T | null {
  let win = getWindow();
  if (!win || win.isDestroyed()) {
    win = createWindow();
  }
  if (!win || win.isDestroyed()) return null;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return win;
}

/** True when the process was launched with `--oculto` (e.g. OS auto-start). */
export function shouldStartHidden(argv: readonly string[] = process.argv): boolean {
  return argv.includes('--oculto');
}

/**
 * Ensures a newly created window becomes visible and focused on `ready-to-show`,
 * with a cancelable `did-finish-load` fallback so it never stays hidden in tray.
 * When `startHidden` is true, initial `show()`/`focus()` are suppressed so the
 * app stays in the system tray until explicitly revealed.
 */
export function attachWindowShowHandlers(
  win: RevealableWindow,
  fallbackMs = 300,
  onReady?: () => void,
  startHidden = false,
): void {
  let revealed = false;
  let fallbackTimer: NodeJS.Timeout | null = null;

  const clearFallback = (): void => {
    if (!fallbackTimer) return;
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  };

  const showOnce = (): void => {
    clearFallback();
    if (revealed || win.isDestroyed()) return;
    revealed = true;
    if (startHidden) return;
    win.show();
    win.focus();
  };

  win.once('ready-to-show', () => {
    showOnce();
    onReady?.();
  });

  if (win.webContents && typeof win.webContents.once === 'function') {
    win.webContents.once('did-finish-load', () => {
      if (revealed || fallbackTimer) return;
      fallbackTimer = setTimeout(showOnce, fallbackMs);
    });
  }

  win.on('closed', clearFallback);
}

/**
 * Runs async shutdown work once with a hard timeout so `before-quit` always
 * releases the single-instance lock instead of hanging on reinstall/relaunch.
 */
export async function runBoundedQuit(
  event: PreventableQuitEvent,
  state: QuitLifecycleState,
  stopWork: () => Promise<void>,
  quitApp: () => void,
  timeoutMs = 2500,
): Promise<void> {
  if (state.cleanupDone) return;
  event.preventDefault();
  if (state.isQuitting) return;
  state.isQuitting = true;

  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      stopWork().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    state.cleanupDone = true;
    quitApp();
  }
}
