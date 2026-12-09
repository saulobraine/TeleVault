'use strict';
// Shared type definitions for the virtual drive index.

import type { VaultMeta } from '../crypto';

/** Reference to a Telegram chat/channel/user peer. */
export interface ChatRef {
  type: string;
  id?: string | number;
  hash?: string | number;
  [key: string]: unknown;
}

/** One Telegram message holding (part of) a file. */
export interface IndexPart {
  msgId: number;
  size?: number;
  encSize?: number;
  chat?: ChatRef | null;
  thumb?: string;
  dono?: boolean;
  [key: string]: unknown;
}

/** A file or directory node in the virtual index. */
export interface IndexNode {
  path: string;
  type: 'file' | 'dir';
  size?: number;
  parts?: IndexPart[];
  mtime?: number;
  ctime?: number;
  fileId?: string;
  wrappedKey?: unknown;
  [key: string]: unknown;
}

/** Folder-to-channel mapping entry. */
export interface FolderChannelEntry {
  path: string;
  title: string;
  ref: ChatRef;
  lastId?: number;
  at?: number;
  off?: boolean;
  apagado?: boolean;
  /** User pause (vs removed/moved off): resume keeps lastId; relink paths skip. */
  paused?: boolean;
  [key: string]: unknown;
}

/** Per-chat sync mirror entry. */
export interface SyncChatEntry {
  key?: string;
  title?: string;
  kind?: string;
  ref?: ChatRef;
  on?: boolean;
  at?: number;
  lastId?: number;
  [key: string]: unknown;
}

/** Index metadata envelope. */
export interface IndexMeta {
  vault?: VaultMeta | null;
  pastas?: Record<string, FolderChannelEntry>;
  sync?: { chats?: Record<string, SyncChatEntry>; ultimo?: number | null; [key: string]: unknown };
  [key: string]: unknown;
}

/** Serialized index document. */
export interface IndexJson {
  app?: string;
  version?: number;
  rev?: number;
  savedAt?: number;
  nodes?: IndexNode[];
  meta?: IndexMeta;
}

/** Aggregated index statistics. */
export interface IndexStats {
  files: number;
  dirs: number;
  bytes: number;
}