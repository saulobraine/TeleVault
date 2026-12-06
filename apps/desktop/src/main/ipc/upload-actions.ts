'use strict';

import * as fs from 'node:fs';
import * as http from 'node:http';
import { encodeRemotePath } from '../../cfapi/upload-bridge';
import type { Engine } from '../../engine';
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
  engine: Pick<Engine, 'vaultStatus' | 'server'>;
}

export interface DriveServerEndpoint {
  port: number;
  token: string;
}

function validateUploadItem(raw: UploadFileRequestItem): ValidatedUploadItem {
  const localPath = typeof raw?.localPath === 'string' ? raw.localPath.trim() : '';
  if (!localPath) {
    throw new Error('Caminho local do arquivo não informado.');
  }
  if (!fs.existsSync(localPath)) {
    throw new Error(`Arquivo local não encontrado: ${localPath}`);
  }
  const stat = fs.statSync(localPath);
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

async function ensureParentDirs(
  endpoint: DriveServerEndpoint,
  remotePath: string,
  ensured: Set<string>,
): Promise<void> {
  const parts = remotePath.split('/').filter(Boolean);
  parts.pop();
  let current = '';
  for (const seg of parts) {
    current += `/${seg}`;
    if (ensured.has(current)) continue;
    await sendMkcol(endpoint, current);
    ensured.add(current);
  }
}

function streamPutFile(endpoint: DriveServerEndpoint, item: ValidatedUploadItem): Promise<void> {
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
  const item = validateUploadItem({ localPath, remotePath });
  await ensureParentDirs(endpoint, item.remotePath, ensuredDirs);
  await streamPutFile(endpoint, item);
}

/** Validates and uploads queued local files through the loopback DriveServer PUT pipeline. */
export async function handleUploadArquivos(
  ctx: UploadActionsContext,
  rawItems: unknown,
): Promise<{ ok: true; uploaded: number }> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error('Nenhum arquivo informado para envio.');
  }
  const endpoint = requireActiveDriveEndpoint(ctx);
  const items = rawItems.map((raw) => validateUploadItem((raw || {}) as UploadFileRequestItem));
  const ensuredDirs = new Set<string>();
  for (const item of items) {
    await ensureParentDirs(endpoint, item.remotePath, ensuredDirs);
    await streamPutFile(endpoint, item);
  }
  return { ok: true, uploaded: items.length };
}
