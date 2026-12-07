import http = require('node:http');
import type { IndexStore as TypedIndexStore } from '../index-store/index-store';
import type { DriveServer } from '../webdav/server';

/**
 * Fetch a plaintext byte range through DriveServer. The server owns Telegram
 * part stitching and decryption; the sidecar uses the same loopback Range API.
 */
export async function hydrateRangeFromDriveServer(
  indexStore: TypedIndexStore,
  driveServer: DriveServer,
  fileId: string,
  offset: number,
  length: number,
): Promise<Buffer> {
  const node = [...indexStore.nodes.values()].find(
    (candidate) => candidate.type === 'file' && candidate.fileId === fileId,
  );
  if (!node) throw new Error(`File not found in IndexStore: ${fileId}`);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new Error('Invalid Fetch Data range');
  }
  if (length === 0) return Buffer.alloc(0);
  if (!driveServer.port) throw new Error('DriveServer is not listening');

  const remotePath = node.path.split('/').map(encodeURIComponent).join('/');
  const url = new URL(remotePath.startsWith('/') ? remotePath : `/${remotePath}`, `http://127.0.0.1:${driveServer.port}`);
  const headers: http.OutgoingHttpHeaders = { Range: `bytes=${offset}-${offset + length - 1}` };
  if (driveServer.token) headers.Authorization = `Bearer ${driveServer.token}`;

  return new Promise<Buffer>((resolve, reject) => {
    const request = http.get(url, { headers, timeout: 60_000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | Uint8Array) => chunks.push(Buffer.from(chunk)));
      response.on('error', reject);
      response.on('end', () => {
        const body = Buffer.concat(chunks);
        if (response.statusCode !== 206) {
          reject(new Error(`DriveServer Range request failed: HTTP ${response.statusCode ?? 0}`));
          return;
        }
        if (body.length !== length) {
          reject(new Error(`DriveServer returned ${body.length} bytes for ${length}-byte range`));
          return;
        }
        resolve(body);
      });
    });
    request.on('timeout', () => request.destroy(new Error('DriveServer Range request timed out')));
    request.on('error', reject);
  });
}
