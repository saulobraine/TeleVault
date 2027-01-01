'use strict';

import { dialog } from 'electron';
import type { IpcContext } from './system-actions';
import { createDefaultDriveEnumerator } from '../../local-sync/drive-enumerator';
import type { DriveEnumerator } from '../../local-sync/drive-enumerator';
import type {
  AddLocalRootInput,
  LocalDriveInfo,
  LocalRootMode,
  LocalRootPreview,
  LocalRootStatus,
  PickLocalFolderResult,
  PreviewLocalRootInput,
  RemoveLocalRootInput,
  RemoveLocalRootResult,
  SetLocalRootPausedInput,
  UpdateLocalRootModeInput,
} from '../../local-sync/types';

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label}: payload inválido.`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Campo inválido: ${field}.`);
  }
  return value;
}

function requireMode(value: unknown): LocalRootMode {
  if (value === 'backup' || value === 'mirror') return value;
  throw new Error('Modo inválido. Escolha "backup" ou "mirror".');
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error('Campo de texto inválido.');
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Error(`Campo inválido: ${field}.`);
  return value;
}

const MAX_CUSTOM_EXCLUSIONS = 200;
const MAX_CUSTOM_EXCLUSION_LENGTH = 256;

function optionalStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error('Lista de exclusões inválida.');
  if (value.length > MAX_CUSTOM_EXCLUSIONS) {
    throw new Error(`Lista de exclusões excede o limite de ${MAX_CUSTOM_EXCLUSIONS} itens.`);
  }
  return value.map((item) => {
    if (typeof item !== 'string') throw new Error('Item de exclusão inválido.');
    if (item.length > MAX_CUSTOM_EXCLUSION_LENGTH) {
      throw new Error(`Item de exclusão excede o limite de ${MAX_CUSTOM_EXCLUSION_LENGTH} caracteres.`);
    }
    return item;
  });
}

export async function handleListLocalDrives(
  enumerator: DriveEnumerator = createDefaultDriveEnumerator(),
): Promise<LocalDriveInfo[]> {
  return enumerator.listDrives();
}

export async function handlePickLocalFolder(ctx: IpcContext): Promise<PickLocalFolderResult> {
  const mainWindow = ctx.bootstrap._mainWindow;
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, {
        title: 'Selecionar pasta ou drive para sincronizar',
        properties: ['openDirectory'],
      })
    : await dialog.showOpenDialog({
        title: 'Selecionar pasta ou drive para sincronizar',
        properties: ['openDirectory'],
      });
  if (result.canceled || !result.filePaths.length) {
    return { canceled: true };
  }
  return { canceled: false, path: result.filePaths[0] };
}

export async function handlePreviewLocalRoot(
  ctx: IpcContext,
  rawInput: unknown,
): Promise<LocalRootPreview> {
  const payload = requireObject(rawInput, 'previewLocalRoot');
  const input: PreviewLocalRootInput = {
    localPath: requireString(payload.localPath, 'localPath'),
    mode: requireMode(payload.mode),
    displayName: optionalString(payload.displayName),
    ignoreDevArtifacts: optionalBoolean(payload.ignoreDevArtifacts, 'ignoreDevArtifacts'),
  };
  return ctx.engine.localSync.previewRoot(input);
}

export async function handleListLocalRoots(ctx: IpcContext): Promise<LocalRootStatus[]> {
  return ctx.engine.localSync.listRoots();
}

export async function handleAddLocalRoot(
  ctx: IpcContext,
  rawInput: unknown,
): Promise<LocalRootStatus> {
  const payload = requireObject(rawInput, 'addLocalRoot');
  const input: AddLocalRootInput = {
    localPath: requireString(payload.localPath, 'localPath'),
    mode: requireMode(payload.mode),
    displayName: optionalString(payload.displayName),
    ignoreDevArtifacts: optionalBoolean(payload.ignoreDevArtifacts, 'ignoreDevArtifacts'),
    customExclusions: optionalStringArray(payload.customExclusions),
  };
  return ctx.engine.localSync.addRoot(input);
}

export async function handleUpdateLocalRootMode(
  ctx: IpcContext,
  rawInput: unknown,
): Promise<LocalRootStatus> {
  const payload = requireObject(rawInput, 'updateLocalRootMode');
  const input: UpdateLocalRootModeInput = {
    id: requireString(payload.id, 'id'),
    mode: requireMode(payload.mode),
  };
  return ctx.engine.localSync.updateMode(input);
}

export async function handleSetLocalRootPaused(
  ctx: IpcContext,
  rawInput: unknown,
): Promise<LocalRootStatus> {
  const payload = requireObject(rawInput, 'setLocalRootPaused');
  if (typeof payload.paused !== 'boolean') throw new Error('Campo inválido: paused.');
  const input: SetLocalRootPausedInput = {
    id: requireString(payload.id, 'id'),
    paused: payload.paused,
  };
  return ctx.engine.localSync.setPaused(input);
}

export async function handleRemoveLocalRoot(
  ctx: IpcContext,
  rawInput: unknown,
): Promise<RemoveLocalRootResult> {
  const payload = requireObject(rawInput, 'removeLocalRoot');
  if (typeof payload.deleteRemote !== 'boolean') throw new Error('Campo inválido: deleteRemote.');
  const input: RemoveLocalRootInput = {
    id: requireString(payload.id, 'id'),
    deleteRemote: payload.deleteRemote,
  };
  return ctx.engine.localSync.removeRoot(input);
}
