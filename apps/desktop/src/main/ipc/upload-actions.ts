'use strict';

import * as fs from 'node:fs';
import * as http from 'node:http';
import { encodeRemotePath } from '../../cfapi/upload-bridge';
import type { Engine } from '../../engine';
import { clampTransfers } from '../../tuning';
import { normalizeSafeRelativePath } from './drive-actions';

export interface UploadFileRequestItem {
  localPath?: unknown;
  remotePath?: unknown;
}

export interface ValidatedUploadItem {
  localPath: string;
  remotePath: string;
  size: number;
}

export interface UploadActionsContext {
  engine: Pick<Engine, 'vaultStatus' | 'server'> & {
    config?: { transfersSimultaneas?: unknown };
    log?: (...args: unknown[]) => void;
  };
}

export interface DriveServerEndpoint {
  port: number;
  token: string;
}

class UploadHttpError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'UploadHttpError';
  }
}

async function validateUploadItem(raw: UploadFileRequestItem): Promise<ValidatedUploadItem> {
  const localPath = typeof raw?.localPath === 'string' ? raw.localPath.trim() : '';
  if (!localPath) {
    throw new Error('Caminho local do arquivo não informado.');
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(localPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(`Arquivo local não encontrado: ${localPath}`);
    }
    throw err;
  }
  if (!stat.isFile()) {
    throw new Error(`Caminho local não é um arquivo: ${localPath}`);
  }
  const relPath = normalizeSafeRelativePath(raw?.remotePath);
  return { localPath, remotePath: `/${relPath}`, size: stat.size };
}

function requireActiveDriveEndpoint(ctx: UploadActionsContext): DriveServerEndpoint {
  if (ctx.engine.vaultStatus() !== 'desbloqueado') {
    throw new Error('Cofre bloqueado — desbloqueie para enviar arquivos.');
  }
  const port = Number(ctx.engine.server?.port || 0);
  if (!port) {
    throw new Error('Servidor WebDAV local não está ativo.');
  }
  return { port, token: String(ctx.engine.server?.token || '') };
}

function sendMkcol(endpoint: DriveServerEndpoint, dirPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {};
    if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: endpoint.port,
        method: 'MKCOL',
        path: encodeRemotePath(dirPath),
        headers,
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        if ((status >= 200 && status < 300) || status === 405) {
          resolve();
          return;
        }
        reject(new UploadHttpError(`Falha ao criar pasta ${dirPath} (HTTP ${status}).`, status));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function ensureSingleDirLocked(
  endpoint: DriveServerEndpoint,
  dirPath: string,
  ensured: Set<string>,
  dirLocks: Map<string, Promise<void>>,
): Promise<void> {
  if (ensured.has(dirPath)) return;
  const inflight = dirLocks.get(dirPath);
  if (inflight) {
    await inflight;
    return;
  }
  const op = sendMkcol(endpoint, dirPath)
    .then(() => { ensured.add(dirPath); })
    .finally(() => { dirLocks.delete(dirPath); });
  dirLocks.set(dirPath, op);
  await op;
}

async function ensureParentDirs(
  endpoint: DriveServerEndpoint,
  remotePath: string,
  ensured: Set<string>,
  dirLocks: Map<string, Promise<void>> = new Map<string, Promise<void>>(),
): Promise<void> {
  const parts = remotePath.split('/').filter(Boolean);
  parts.pop();
  let current = '';
  for (const seg of parts) {
    current += `/${seg}`;
    await ensureSingleDirLocked(endpoint, current, ensured, dirLocks);
  }
}

function streamPutFile(endpoint: DriveServerEndpoint, item: ValidatedUploadItem, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = {
      'Content-Length': item.size,
      'Content-Type': 'application/octet-stream',
    };
    if (endpoint.token) headers.Authorization = `Bearer ${endpoint.token}`;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: endpoint.port,
        method: 'PUT',
        path: encodeRemotePath(item.remotePath),
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolve();
            return;
          }
          const detail = Buffer.concat(chunks).toString('utf8').trim();
          reject(new UploadHttpError(`Falha no envio de ${item.remotePath} (HTTP ${status})${detail ? `: ${detail}` : '.'}`, status));
        });
      },
    );
    req.on('error', reject);
    const stream = fs.createReadStream(item.localPath);
    const onAbort = () => {
      stream.destroy();
      req.destroy(new Error('Upload cancelado (falha em item irmão).'));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    stream.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    stream.pipe(req);
  });
}

/** Validates, creates missing parent folders via MKCOL, and streams one local file via PUT to DriveServer. */
export async function uploadFileToDriveServer(
  endpoint: DriveServerEndpoint,
  localPath: string,
  remotePath: string,
  ensuredDirs: Set<string> = new Set<string>(),
): Promise<void> {
  const item = await validateUploadItem({ localPath, remotePath });
  await ensureParentDirs(endpoint, item.remotePath, ensuredDirs);
  await streamPutFile(endpoint, item);
}

export interface UploadArquivosResult {
  ok: boolean;
  uploaded: number;
  failed: string[];
  errors: string[];
}

/** Validates and uploads queued local files through the loopback DriveServer PUT pipeline. */
export async function handleUploadArquivos(
  ctx: UploadActionsContext,
  rawItems: unknown,
): Promise<UploadArquivosResult> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error('Nenhum arquivo informado para envio.');
  }
  const endpoint = requireActiveDriveEndpoint(ctx);
  const log = typeof ctx.engine.log === 'function' ? ctx.engine.log : () => {};
  log(`[upload-queue] inicio itens=${rawItems.length}`);
  const items = await Promise.all(rawItems.map((raw) => validateUploadItem((raw || {}) as UploadFileRequestItem)));
  const ensuredDirs = new Set<string>();
  const dirLocks = new Map<string, Promise<void>>();
  const concurrency = Math.min(items.length, clampTransfers(ctx.engine.config?.transfersSimultaneas));
  const maxAttempts = 3;
  const retryBaseDelayMs = 500;
  let cursor = 0;
  let uploaded = 0;
  const failed: string[] = [];
  const errors: string[] = [];

  const isRetryableUploadError = (error: unknown): boolean => {
    if (error instanceof UploadHttpError) {
      const status = error.statusCode;
      return status === 408 || status === 425 || status === 429 || status >= 500;
    }
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as NodeJS.ErrnoException).code || '')
      : '';
    return ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(code);
  };

  const waitBeforeRetry = (delayMs: number): Promise<void> => new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });

  const uploadWithRetry = async (item: ValidatedUploadItem, index: number): Promise<void> => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await ensureParentDirs(endpoint, item.remotePath, ensuredDirs, dirLocks);
        await streamPutFile(endpoint, item);
        uploaded++;
        log(`[upload-queue] item concluido idx=${index} path=${item.remotePath} attempt=${attempt}`);
        return;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const retryable = isRetryableUploadError(error);
        if (!retryable || attempt === maxAttempts) {
          failed.push(item.remotePath);
          errors.push(detail);
          log(`[upload-queue] item falhou idx=${index} path=${item.remotePath} attempts=${attempt} retryable=${retryable} causa=${detail}`);
          return;
        }
        const delayMs = retryBaseDelayMs * (2 ** (attempt - 1));
        log(`[upload-queue] item retry idx=${index} path=${item.remotePath} attempt=${attempt + 1}/${maxAttempts} delayMs=${delayMs} causa=${detail}`);
        await waitBeforeRetry(delayMs);
      }
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      const item = items[index];
      log(`[upload-queue] item inicio idx=${index} path=${item.remotePath} bytes=${item.size}`);
      await uploadWithRetry(item, index);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const result: UploadArquivosResult = { ok: failed.length === 0, uploaded, failed, errors };
  log(`[upload-queue] agregado ok=${result.ok} uploaded=${uploaded} failed=${failed.length} errors=${errors.length}`);
  return result;
}
