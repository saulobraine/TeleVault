'use strict';
// Shared types for folder-to-channel sync.
import type { IndexStore, IndexNode, IndexPart, ChatRef } from '../index-store';
import type { TgMessage, ExtractedMediaInfo } from '../telegram';

/** Config slice read by the folder sync. */
export interface FolderConfig {
  pastasCanais?: boolean;
  [key: string]: unknown;
}

/** Telegram surface used by the folder sync. */
export interface FolderTg {
  createChannel(title: string): Promise<ChatRef>;
  ensureChannelNoAutoDelete?(ref: ChatRef): Promise<void>;
  renameChannel(ref: ChatRef, title: string): Promise<void>;
  forwardMessages(fromRef: ChatRef | null, ids: number[], toRef: ChatRef): Promise<Array<number | null>>;
  messagesExist(ref: ChatRef, ids: number[]): Promise<boolean[]>;
  channelExists(ref: ChatRef): Promise<boolean>;
  listOwnChannels(): Promise<Array<{ id: string; hash: string; title: string }>>;
  scanChannel(ref: ChatRef, minId: number): AsyncGenerator<{ msg: TgMessage; info: ExtractedMediaInfo | null }>;
}

/** Engine surface consumed by the folder sync. */
export interface FolderEngine {
  config: FolderConfig;
  index: IndexStore;
  tg: FolderTg | null;
  log(...args: unknown[]): void;
  deleteOrphanFolders(parts: IndexPart[]): Promise<unknown> | unknown;
}

/** A node part queued for relocation to a folder channel. */
export interface PartRef {
  n: IndexNode;
  i: number;
}

/** A node part queued for delete verification. */
export interface OwnedPart {
  n: IndexNode;
  id: number;
}

/** Mutable scan state shared while walking a channel. */
export interface ChannelScanState {
  maxId: number;
  count: number;
  minDeferred: number;
}