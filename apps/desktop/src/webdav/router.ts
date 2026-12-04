// HTTP method dispatch for the WebDAV server.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DAV_ALLOW_HEADER } from './constants';
import { handleGet } from './download';
import { handlePropfind, handleProppatch } from './listing';
import { handleDelete, handleLock, handleMkcol, handleMoveCopy } from './mutations';
import { handlePut } from './put';
import type { DriveContext } from './types';

export async function dispatchMethod(ctx: DriveContext, req: IncomingMessage, res: ServerResponse, reqPath: string): Promise<void> {
  switch (req.method) {
    case 'OPTIONS':
      res.writeHead(200, { Allow: DAV_ALLOW_HEADER });
      res.end();
      return;
    case 'PROPFIND': return handlePropfind(ctx, req, res, reqPath);
    case 'PROPPATCH': return handleProppatch(ctx, req, res, reqPath);
    case 'GET':
    case 'HEAD': return handleGet(ctx, req, res, reqPath);
    case 'PUT': return handlePut(ctx, req, res, reqPath);
    case 'DELETE': return handleDelete(ctx, req, res, reqPath);
    case 'MKCOL': return handleMkcol(ctx, req, res, reqPath);
    case 'MOVE':
    case 'COPY': return handleMoveCopy(ctx, req, res, reqPath);
    case 'LOCK': return handleLock(ctx, req, res, reqPath);
    case 'UNLOCK':
      res.writeHead(204);
      res.end();
      return;
    default:
      res.writeHead(405);
      res.end();
      return;
  }
}