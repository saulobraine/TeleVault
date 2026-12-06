// Request path decoding, token-prefix stripping and authorization checks.
import { norm } from '../index-store';
import type { IncomingMessage } from 'node:http';
import type { StrippedPath } from './types';

export function rawPathname(rawUrl: string | string[] | undefined): string {
  const url = new URL(String(rawUrl), 'http://x');
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

export function stripTokenPrefix(token: string | null, pathname: string): StrippedPath {
  if (!token) return { matched: false, path: norm(pathname) };
  const prefix = `/${token}`;
  if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
    return { matched: true, path: norm(pathname.slice(prefix.length) || '/') };
  }
  return { matched: false, path: norm(pathname) };
}

export function isAuthorized(token: string | null, req: IncomingMessage, stripped: StrippedPath): boolean {
  if (!token) return true;
  const auth = req.headers.authorization || '';
  return auth === `Bearer ${token}` || stripped.matched;
}