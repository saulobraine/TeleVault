'use strict';
// IPC controller: bridges renderer <-> engine.
import { ipcMain, WebContents } from 'electron';
import type { Engine } from '../engine';

export class IpcController {
  private engine: Engine;
  private sender: WebContents | null = null;

  constructor(engine: Engine) {
    this.engine = engine;
    this.setupHandlers();
  }

  setSender(webContents: WebContents): void {
    this.sender = webContents;
    this.engine.onState = (state) => this.send('engine:state', state);
  }

  private setupHandlers(): void {
    ipcMain.handle('engine:action', async (_e, action: string, payload?: unknown) => {
      try {
        const fn: unknown = Reflect.get(this.engine, action);
        if (typeof fn !== 'function') throw new Error(`Ação desconhecida: ${action}`);
        return await fn.call(this.engine, payload);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });

    ipcMain.handle('engine:getState', () => this.engine.state());
  }

  send(channel: string, data: unknown): void {
    this.sender?.send(channel, data);
  }
}