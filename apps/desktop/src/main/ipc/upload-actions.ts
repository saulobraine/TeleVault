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
        reject(new Error(`Falha ao criar pasta ${dirPath} (HTTP ${status}).`));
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
          reject(new Error(`Falha no envio de ${item.remotePath} (HTTP ${status})${detail ? `: ${detail}` : '.'}`));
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
  let cursor = 0;

  // Cancelamento cooperativo entre irmãos: o primeiro erro aborta os PUTs
  // em voo e impede os próximos itens. Antes, Promise.all rejeitava no 1º
  // erro enquanto os irmãos seguiam sem registro.
  const controllers = new Set<AbortController>();
  let uploaded = 0;
  const failed: string[] = [];
  const errors: string[] = [];
  let firstFailure = false;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (firstFailure) return;
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx];
      const controller = new AbortController();
      controllers.add(controller);
      log(`[upload-queue] item inicio idx=${idx} path=${item.remotePath} bytes=${item.size}`);
      try {
        await ensureParentDirs(endpoint, item.remotePath, ensuredDirs, dirLocks);
        if (firstFailure) return;
        await streamPutFile(endpoint, item, controller.signal);
        uploaded++;
        log(`[upload-queue] item concluido idx=${idx} path=${item.remotePath}`);
      } catch (err) {
        // Aborto cooperativo não é falha do item: só a causa-raiz entra.
        if (!controller.signal.aborted) {
          failed.push(item.remotePath);
          const detail = err instanceof Error ? err.message : String(err);
          errors.push(detail);
          log(`[upload-queue] item falhou idx=${idx} path=${item.remotePath} causa=${detail}`);
        } else {
          log(`[upload-queue] item cancelado (irmao) idx=${idx} path=${item.remotePath}`);
        }
        if (!firstFailure) {
          firstFailure = true;
          for (const other of controllers) {
            if (other !== controller) other.abort();
          }
          log(`[upload-queue] cancelando irmaos apos primeira falha idx=${idx}`);
        }
      } finally {
        controllers.delete(controller);
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const result: UploadArquivosResult = { ok: failed.length === 0, uploaded, failed, errors };
  log(`[upload-queue] agregado ok=${result.ok} uploaded=${uploaded} failed=${failed.length} errors=${errors.length}`);
  return result;
}
