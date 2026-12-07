'use strict';

export type DiagnosticSafety = 'safe-local' | 'cloud-files' | 'unknown';

export interface DiagnosticApp {
  setPath(name: 'userData', value: string): void;
  requestSingleInstanceLock(): boolean;
  whenReady(): Promise<unknown>;
  quit(): void;
}

export interface DiagnosticWindow {
  load(): Promise<void>;
  showStatus(status: DiagnosticDisplayStatus): Promise<void> | void;
}

export interface DiagnosticDisplayStatus {
  sourceProfile: 'not-selected' | 'blocked-cloud-files' | 'blocked-unknown' | 'safe-no-config' | 'safe-config';
  configSizeBytes?: number;
  localIndexPresent?: boolean;
  localIndexSizeBytes?: number;
}

export interface StartupDiagnosticDependencies {
  app: DiagnosticApp;
  appReadyTimeoutMs?: number;
  createIsolatedUserData: () => { path: string; log: (line: string) => void; cleanup: () => void }
    | Promise<{ path: string; log: (line: string) => void; cleanup: () => void }>;
  probeIsolatedPath: (profilePath: string) => DiagnosticSafety | Promise<DiagnosticSafety>;
  probeSourceProfile: (sourceProfile: string) => Promise<DiagnosticDisplayStatus>;
  createWindow: (onMilestone: (stage: string, elapsedMs: number) => void) => DiagnosticWindow;
  now: () => number;
}

/** Opt-in diagnostic flow: it never constructs Engine or imports/runs normal bootstrap services. */
export async function runStartupDiagnostic(
  deps: StartupDiagnosticDependencies,
  sourceProfile?: string,
): Promise<void> {
  const startedAt = deps.now();
  let isolated: ReturnType<StartupDiagnosticDependencies['createIsolatedUserData']>;
  try {
    isolated = await deps.createIsolatedUserData();
  } catch {
    deps.app.quit();
    return;
  }
  const safety = await deps.probeIsolatedPath(isolated.path);
  if (safety !== 'safe-local') {
    isolated.log(`[diag] stage=isolated-userdata event=blocked status=${safety}`);
    isolated.cleanup();
    deps.app.quit();
    return;
  }

  deps.app.setPath('userData', isolated.path);
  isolated.log('[diag] stage=isolated-userdata event=ready status=safe-local');
  if (!deps.app.requestSingleInstanceLock()) {
    isolated.log('[diag] stage=single-instance-lock event=blocked');
    deps.app.quit();
    return;
  }

  const appReadyStartedAt = deps.now();
  const appReadyTimeoutMs = Math.max(1, Math.floor(deps.appReadyTimeoutMs ?? 15_000));
  let appReadyTimer: ReturnType<typeof setTimeout> | null = null;
  const becameReady = await Promise.race([
    deps.app.whenReady().then(() => true, () => false),
    new Promise<boolean>((resolve) => { appReadyTimer = setTimeout(() => resolve(false), appReadyTimeoutMs); }),
  ]);
  if (appReadyTimer) clearTimeout(appReadyTimer);
  if (!becameReady) {
    isolated.log(`[diag] stage=app-ready event=timeout elapsedMs=${Math.max(0, deps.now() - appReadyStartedAt).toFixed(1)} timeoutMs=${appReadyTimeoutMs}`);
    isolated.log('[diag] stage=diagnostic event=aborted reason=app-ready-unavailable');
    deps.app.quit();
    return;
  }
  isolated.log(`[diag] stage=app-ready event=end elapsedMs=${Math.max(0, deps.now() - appReadyStartedAt).toFixed(1)}`);
  const windowStartedAt = deps.now();
  isolated.log('[diag] stage=window-create event=start');
  const window = deps.createWindow((stage, elapsedMs) => {
    isolated.log(`[diag] stage=${stage} elapsedMs=${Math.max(0, elapsedMs).toFixed(1)}`);
  });
  await window.load();
  isolated.log(`[diag] stage=window-create event=end elapsedMs=${(deps.now() - windowStartedAt).toFixed(1)}`);

  let display: DiagnosticDisplayStatus = { sourceProfile: 'not-selected' };
  if (sourceProfile) {
    try {
      display = await deps.probeSourceProfile(sourceProfile);
    } catch {
      display = { sourceProfile: 'blocked-unknown' };
    }
  }
  isolated.log(`[diag] stage=source-profile-inspection status=${display.sourceProfile}`);
  isolated.log(`[diag] stage=source-metadata configBytes=${display.configSizeBytes ?? 'n/a'} localIndex=${display.localIndexPresent === true} indexBytes=${display.localIndexSizeBytes ?? 'n/a'}`);
  await window.showStatus(display);
  isolated.log(`[diag] stage=diagnostic-ready totalElapsedMs=${(deps.now() - startedAt).toFixed(1)}`);
}
