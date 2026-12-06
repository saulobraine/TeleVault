'use strict';
// Main process types.
export interface WindowState {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  maximized?: boolean;
}

export interface EngineAction {
  action: string;
  payload?: unknown;
}

export interface IpcMessage {
  channel: string;
  data: unknown;
}