'use strict';

import fs = require('node:fs');
import http = require('node:http');
import path = require('node:path');
import { pipeline, type Readable } from 'node:stream';
import { encodeRemotePath } from '../cfapi/upload-bridge';
import { isValidComputersRemotePrefix } from './folder-store';
import type { LocalSyncRemoteClient, LocalSyncRemoteFile } from './types';

export interface DriveServerIndexNode {
  path: string;
  type: string;
  size?: number;
  mtime?: number;
}

export interface DriveServerEndpointProvider {
  getEndpoint(): { port: number; token: string } | null;
  listIndexNodes(): DriveServerIndexNode[];
}

function normalizeRemotePath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (cleaned === '/') return '/';
  const withLead = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return withLead.replace(/\/+$/, '');
}

function requestHttp(
  endpoint: { port: number; token: string },
  method: string,
  remotePath: string,
  opts: { bodyStream?: Readable; headers?: Record<string, string | number> } = {},
): Promise<http.IncomingMessage> {
  const encoded = encodeRemotePath(remotePath);
  const headers: Record<string, string | number> = { ...(opts.headers ?? {}) };
  if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: endpoint.port, method, path: encoded, headers },
      (res) => resolve(res),
    );
    req.on('error', reject);
    if (!opts.bodyStream) {
      req.end();
      return;
    }
    pipeline(opts.bodyStream, req, (err) => {
      if (err) reject(err);
    });
  });
}

async function drainBody(res: http.IncomingMessage): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    res.resume();
    res.on('end', resolve);
    res.on('error', reject);
  });
}

export class DriveServerHttpError extends Error {
  readonly statusCode: number;
  readonly retryAfterMs: number | undefined;

  constructor(statusCode: number, method: string, remotePath: string, retryAfterMs?: number) {
    super(`DriveServer respondeu ${statusCode} em ${method} ${remotePath}.`);
    this.name = 'DriveServerHttpError';
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMilliseconds(res: http.IncomingMessage): number | undefined {
  const raw = res.headers['retry-after'];
  if (typeof raw !== 'string') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(24 * 60 * 60 * 1000, Math.ceil(seconds * 1000));
  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return undefined;
  return Math.min(24 * 60 * 60 * 1000, Math.max(0, date - Date.now()));
}

async function ensureStatusOk(res: http.IncomingMessage, method: string, remotePath: string): Promise<void> {
  const status = res.statusCode ?? 0;
  if (status >= 200 && status < 300) {
    await drainBody(res);
    return;
  }
  const retryAfterMs = retryAfterMilliseconds(res);
  await drainBody(res);
  throw new DriveServerHttpError(status, method, remotePath, retryAfterMs);
}

async function ensureParentCollections(
  endpoint: { port: number; token: string },
  remotePath: string,
): Promise<void> {
  const segments = normalizeRemotePath(remotePath).split('/').filter(Boolean).slice(0, -1);
  let current = '';
  for (const segment of segments) {
    current += `/${segment}`;
    const res = await requestHttp(endpoint, 'MKCOL', current);
    const status = res.statusCode ?? 0;
    await drainBody(res);
    if (status >= 200 && status < 300) continue;
    if (status === 405 || status === 409) continue;
    throw new DriveServerHttpError(status, 'MKCOL', current, retryAfterMilliseconds(res));
  }
}

async function writeResponseToFile(res: http.IncomingMessage, localPath: string, mtimeMs: number, expectedSize?: number): Promise<void> {
  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    const retryAfterMs = retryAfterMilliseconds(res);
    await drainBody(res);
    throw new DriveServerHttpError(status, 'GET', localPath, retryAfterMs);
  }
  await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
  const tempPath = `${localPath}.${process.pid}.${Date.now()}.tvtmp`;
  try {
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(tempPath);
      pipeline(res, out, (err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
    const downloaded = await fs.promises.stat(tempPath);
    if (expectedSize !== undefined && downloaded.size !== expectedSize) {
      throw Object.assign(new Error(`Download incompleto: tamanho ${downloaded.size}/${expectedSize} bytes em ${localPath}.`), { code: 'EDOWNLOADINCOMPLETE', retryable: true });
    }
    await fs.promises.rename(tempPath, localPath);
  } catch (error) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  if (mtimeMs > 0) {
    const date = new Date(mtimeMs);
    await fs.promises.utimes(localPath, date, date).catch(() => undefined);
  }
}

export class WebDavLocalSyncRemoteClient implements LocalSyncRemoteClient {
  private readonly _provider: DriveServerEndpointProvider;

  constructor(provider: DriveServerEndpointProvider) {
    this._provider = provider;
  }

  private _requireEndpoint(): { port: number; token: string } {
    const endpoint = this._provider.getEndpoint();
    if (!endpoint || !endpoint.port) {
      throw new Error('Servidor WebDAV local indisponível.');
    }
    return endpoint;
  }

  async listFiles(remotePrefix: string): Promise<LocalSyncRemoteFile[]> {
    if (!isValidComputersRemotePrefix(remotePrefix)) {
      throw new Error(`Prefixo remoto inválido para listagem: ${remotePrefix}`);
    }
    const prefix = normalizeRemotePath(remotePrefix).toLowerCase();
    const withSlash = `${prefix}/`;
    const files: LocalSyncRemoteFile[] = [];
    for (const node of this._provider.listIndexNodes()) {
      if (node.type !== 'file') continue;
      const nodePath = normalizeRemotePath(node.path);
      if (!nodePath.toLowerCase().startsWith(withSlash)) continue;
      files.push({
        relativePath: nodePath.slice(withSlash.length),
        size: Number(node.size) || 0,
        mtimeMs: Number(node.mtime) || 0,
      });
    }
    return files;
  }

  async uploadFile(remotePath: string, localPath: string, size: number, mtimeMs: number): Promise<void> {
    const endpoint = this._requireEndpoint();
    const normalized = normalizeRemotePath(remotePath);
    await ensureParentCollections(endpoint, normalized);
    const headers: Record<string, string | number> = { 'Content-Length': size };
    if (mtimeMs > 0) headers['X-TeleVault-Source-Mtime-Ms'] = Math.trunc(mtimeMs);
    const res = await requestHttp(endpoint, 'PUT', normalized, {
      bodyStream: fs.createReadStream(localPath),
      headers,
    });
    await ensureStatusOk(res, 'PUT', normalized);
  }

  async downloadFile(remotePath: string, localPath: string, mtimeMs: number, expectedSize?: number): Promise<void> {
    const endpoint = this._requireEndpoint();
    const normalized = normalizeRemotePath(remotePath);
    const res = await requestHttp(endpoint, 'GET', normalized);
    await writeResponseToFile(res, localPath, mtimeMs, expectedSize);
  }

  async deleteFile(remotePath: string): Promise<void> {
    const normalized = normalizeRemotePath(remotePath);
    const segments = normalized.slice(1).split('/');
    if (segments.length < 4) {
      throw new Error(`Caminho remoto inválido para remoção: ${remotePath}`);
    }
    const prefix = `/${segments.slice(0, 3).join('/')}`;
    if (!isValidComputersRemotePrefix(prefix)) {
      throw new Error(`Caminho remoto fora de /Computadores/: ${remotePath}`);
    }
    const endpoint = this._requireEndpoint();
    const res = await requestHttp(endpoint, 'DELETE', normalized);
    const status = res.statusCode ?? 0;
    if (status === 404) {
      await drainBody(res);
      return;
    }
    await ensureStatusOk(res, 'DELETE', normalized);
  }

  async deletePrefix(remotePrefix: string): Promise<boolean> {
    if (!isValidComputersRemotePrefix(remotePrefix)) {
      throw new Error(`Prefixo remoto inválido para remoção: ${remotePrefix}`);
    }
    const endpoint = this._requireEndpoint();
    const normalized = normalizeRemotePath(remotePrefix);
    const res = await requestHttp(endpoint, 'DELETE', normalized);
    const status = res.statusCode ?? 0;
    await drainBody(res);
    if (status === 404) return false;
    if (status >= 200 && status < 300) return true;
    throw new Error(`DriveServer respondeu ${status} ao remover ${normalized}.`);
  }
}
