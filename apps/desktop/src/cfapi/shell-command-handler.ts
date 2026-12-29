'use strict';

import type { ShellCommandName } from './shell-socket-server';

export interface ShellCommandHandlerDependencies {
  performFileAction: (action: 'pin' | 'dehydrate', relPath: string) => Promise<unknown>;
  forwardLifecycleEvent: (event: { event: 'fileClosed'; path: string }) => Promise<void>;
  classifyItem?: (relPath: string) => 'file' | 'dir';
  syncFolder?: (relPath: string) => Promise<unknown>;
  openInApp: (relPath: string) => Promise<void>;
}

export function createShellCommandHandler(dependencies: ShellCommandHandlerDependencies) {
  const inFlight = new Map<string, Promise<void>>();
  return async (command: ShellCommandName, relPath: string): Promise<void> => {
    const key = `${command}:${relPath.replace(/\\/g, '/').split('/').filter(Boolean).join('/').toLowerCase()}`;
    const existing = inFlight.get(key);
    if (existing) return existing;

    const operation = (async () => {
      if (command === 'pin') {
        await dependencies.performFileAction('pin', relPath);
        return;
      }
      if (command === 'unpin') {
        await dependencies.performFileAction('dehydrate', relPath);
        return;
      }
      if (command === 'sync') {
        if (dependencies.classifyItem?.(relPath) === 'dir') {
          if (!dependencies.syncFolder) throw new Error('Sincronizacao por pasta indisponivel.');
          await dependencies.syncFolder(relPath);
          return;
        }
        await dependencies.forwardLifecycleEvent({ event: 'fileClosed', path: relPath });
        return;
      }
      await dependencies.openInApp(relPath);
    })();
    inFlight.set(key, operation);
    try {
      await operation;
    } finally {
      if (inFlight.get(key) === operation) inFlight.delete(key);
    }
  };
}
