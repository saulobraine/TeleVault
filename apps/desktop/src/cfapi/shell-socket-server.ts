'use strict';

import crypto = require('node:crypto');
import net = require('node:net');
import os = require('node:os');
import path = require('node:path');

export type ShellCommandName = 'pin' | 'unpin' | 'sync' | 'open';

const SHELL_COMMAND_NAMES = new Set<ShellCommandName>(['pin', 'unpin', 'sync', 'open']);

function isShellCommandName(value: unknown): value is ShellCommandName {
  return typeof value === 'string' && SHELL_COMMAND_NAMES.has(value as ShellCommandName);
}

export interface ShellStateResult {
  status: string;
  inSync: boolean;
  message?: string;
}

export type ShellThumbnailResult =
  | { ok: true; mime: string; dataBase64: string }
  | { ok: false; reason: string };

export interface ShellSocketServerOptions {
  pipeName?: string;
  syncRootPath: string;
  getState: (relPath: string) => Promise<ShellStateResult>;
  getThumbnail: (relPath: string, size?: number) => Promise<ShellThumbnailResult>;
  invokeCommand: (command: ShellCommandName, relPath: string) => Promise<void>;
}

interface ShellRequest {
  id?: string;
  op?: string;
  path?: string;
  command?: ShellCommandName;
  size?: number;
}

/** Requests are tiny NDJSON lines (a path + op); anything past this is abuse. */
export const MAX_SHELL_PIPE_LINE_BYTES = 64 * 1024;

/**
 * The pipe name is deterministic per username by design: the shell-extension
 * DLL derives the same name from USERNAME (pipe_client.rs) and there is no
 * other discovery channel, so a per-process random suffix would break every
 * Explorer client. Documented residue: a process in the same logon session
 * can predict the name, squat it (availability) or connect as a client
 * (state spoofing within the same user). A randomized name published through
 * the registry is the upgrade path if this threat model ever matters.
 */
export function defaultShellPipeName(username: string = os.userInfo().username): string {
  const hash = crypto.createHash('sha256').update(username.toLowerCase()).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\TeleVaultShellExt-${hash}`;
}

function resolveInsideSyncRoot(syncRootPath: string, targetPath: string): string | null {
  const rootResolved = path.win32.resolve(syncRootPath);
  const targetResolved = path.win32.resolve(rootResolved, targetPath);
  const rootLower = rootResolved.toLowerCase();
  const targetLower = targetResolved.toLowerCase();
  if (targetLower === rootLower) return '';
  if (!targetLower.startsWith(`${rootLower}\\`)) return null;
  return targetResolved.slice(rootResolved.length + 1).replace(/\\/g, '/');
}

export class ShellSocketServer {
  private readonly _opts: ShellSocketServerOptions;
  private readonly _pipeName: string;
  private _server: net.Server | null = null;
  private _vaultLocked = false;

  constructor(opts: ShellSocketServerOptions) {
    this._opts = opts;
    this._pipeName = opts.pipeName ?? defaultShellPipeName();
  }

  get pipeName(): string {
    return this._pipeName;
  }

  setVaultLocked(locked: boolean): void {
    this._vaultLocked = locked;
  }

  async start(): Promise<void> {
    if (this._server) return;
    const server = net.createServer((socket) => this._handleSocket(socket));
    this._server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this._pipeName, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    const server = this._server;
    this._server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private _handleSocket(socket: net.Socket): void {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_SHELL_PIPE_LINE_BYTES) {
        socket.write(`${JSON.stringify({ id: null, ok: false, reason: 'request-too-large' })}\n`);
        socket.destroy();
        buffer = '';
        return;
      }
      buffer = this._drainLines(socket, buffer);
    });
  }

  private _drainLines(socket: net.Socket, buffer: string): string {
    let current = buffer;
    let newlineIdx = current.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = current.slice(0, newlineIdx).trim();
      current = current.slice(newlineIdx + 1);
      if (line.length > 0) void this._processLine(socket, line);
      newlineIdx = current.indexOf('\n');
    }
    return current;
  }

  private async _processLine(socket: net.Socket, line: string): Promise<void> {
    let req: ShellRequest;
    try {
      req = JSON.parse(line) as ShellRequest;
    } catch {
      socket.write(`${JSON.stringify({ id: null, ok: false, reason: 'invalid-json' })}\n`);
      return;
    }
    try {
      const response = await this._dispatch(req);
      socket.write(`${JSON.stringify(response)}\n`);
    } catch {
      const reason = req.op === 'invokeCommand' ? 'command-failed' : 'request-failed';
      socket.write(`${JSON.stringify({ id: req.id ?? null, ok: false, reason })}\n`);
    }
  }

  private async _dispatch(req: ShellRequest): Promise<Record<string, unknown>> {
    const id = req.id ?? null;
    const relPath = typeof req.path === 'string' ? resolveInsideSyncRoot(this._opts.syncRootPath, req.path) : null;
    if (relPath === null) return { id, ok: false, reason: 'path-outside-sync-root' };

    if (req.op === 'getState') {
      if (this._vaultLocked) return { id, ok: true, status: 'locked', inSync: false, message: 'Cofre bloqueado' };
      const state = await this._opts.getState(relPath);
      return { id, ok: true, status: state.status, inSync: state.inSync, message: state.message ?? '' };
    }

    if (req.op === 'getThumbnail') {
      const requestedSize = typeof req.size === 'number' && Number.isFinite(req.size)
        ? Math.max(16, Math.min(1024, Math.floor(req.size)))
        : 256;
      const thumb = await this._opts.getThumbnail(relPath, requestedSize);
      return { id, ...thumb };
    }

    if (req.op === 'invokeCommand') {
      if (!isShellCommandName(req.command)) return { id, ok: false, reason: 'unsupported-command' };
      await this._opts.invokeCommand(req.command, relPath);
      return { id, ok: true };
    }

    return { id, ok: false, reason: 'unsupported-op' };
  }
}
