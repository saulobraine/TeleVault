'use strict';
// Main process constants.
export const IPC_CHANNELS = {
  ENGINE_STATE: 'engine:state',
  ENGINE_ACTION: 'engine:action',
  ENGINE_LOG: 'engine:log',
  UPDATE_STATUS: 'update:status',
} as const;

export const WINDOW_DEFAULTS = {
  width: 1100,
  height: 700,
  minWidth: 900,
  minHeight: 600,
} as const;