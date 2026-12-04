'use strict';
// Folder-sync constants and part tags.
import { partKey } from '../sync';
import type { IndexPart } from '../index-store';

export const CAPTION_WAIT_MS = 10 * 60 * 1000;

export const partTagKey = (pt: IndexPart): string => partKey(pt) || `tdc:${pt.msgId}`;