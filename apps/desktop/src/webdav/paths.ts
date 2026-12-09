// Request path decoding, token-prefix stripping and authorization checks.
import { createHash, timingSafeEqual } from 'node:crypto';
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

function bearerMatches(authorization: string, token: string): boolean {
  const providedDigest = createHash('sha256').update(authorization, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(`Bearer ${token}`, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function isAuthorized(token: string | null, req: IncomingMessage, stripped: StrippedPath): boolean {
  if (!token) return true;
  const auth = req.headers.authorization || '';
  return bearerMatches(auth, token) || stripped.matched;
}