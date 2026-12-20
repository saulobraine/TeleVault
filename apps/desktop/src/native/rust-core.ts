import path from 'node:path';

export interface ImportedVaultKey {
  masterKey: Buffer;
  vaultJson: string | null | undefined;
  encrypted: boolean;
}

export interface NativeRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): Promise<'stopped' | 'running' | 'shutting_down'>;
}

export interface NativeTransferControl {
  pause(): void;
  resume(): void;
  cancel(): void;
  isCancelled(): boolean;
  waitUntilRunning(): Promise<void>;
}

export interface NativeTransportBridge {
  /**
   * Executes one JSON transport request through a serialized async JS callback.
   * The callback resolves to JSON `{ ok: true, confirmedBytes }` or
   * `{ ok: false, retryable, message }`; rejected promises propagate as errors.
   */
  execute(requestJson: string): Promise<string>;
}

/**
 * Owns the Rust TransferExecutor and its durable journal. The callback handles
 * one generic transfer request and returns a validated final confirmed-byte
 * envelope. During the callback it may call reportProgress or reportPartConfirmed;
 * each Promise resolves only after the corresponding journal/checkpoint is durable.
 * Telegram protocol context is supplied to runNext as bounded, versioned JSON.
 */
export interface NativeTransferExecutor {
  enqueue(id: string, direction: 'upload' | 'download', totalBytes: number): Promise<string>;
  /** Waits until transport-confirmed bytes have been durably saved to the Rust journal. */
  reportProgress(id: string, confirmedBytes: number): Promise<void>;
  /** Persists a zero-based Telegram part index after the remote RPC confirms success. */
  reportPartConfirmed(id: string, partIndex: number): Promise<void>;
  runNext(protocolContextJson?: string): Promise<string | null>;
  snapshot(): Promise<string>;
  pause(): void;
  resume(): void;
  cancel(): void;
  close(): void;
}

export interface RustCoreBindings {
  coreVersion(): string;
  NativeRuntime: new () => NativeRuntime;
  NativeTransferControl: new () => NativeTransferControl;
  NativeTransportBridge: new (callback: (requestJson: string) => Promise<string>) => NativeTransportBridge;
  NativeTransferExecutor: new (
    maxAttempts: number,
    checkpointPath: string,
    initialDelayMs: number,
    maxDelayMs: number,
    multiplier: number,
    callback: (requestJson: string) => Promise<string>,
    partCheckpointDirectory?: string,
  ) => NativeTransferExecutor;
  deriveMasterKey(password: Buffer, salt: Buffer, n: number, r: number, p: number): Promise<Buffer>;
  generateFileKey(): Buffer;
  createKeyCheck(masterKey: Buffer): string;
  verifyKeyCheck(masterKey: Buffer, envelopeJson: string): boolean;
  wrapFileKey(masterKey: Buffer, fileKey: Buffer, fileId: string): string;
  unwrapFileKey(masterKey: Buffer, envelopeJson: string, fileId: string): Buffer;
  encryptBlock(fileKey: Buffer, plaintext: Buffer, metadataJson: string): Buffer;
  decryptBlock(fileKey: Buffer, encrypted: Buffer, metadataJson: string): Buffer;
  encryptIndexPayload(masterKey: Buffer, json: Buffer): Promise<Buffer>;
  decryptIndexPayload(masterKey: Buffer, payload: Buffer): Promise<Buffer>;
  exportVaultKeyPayload(masterKey: Buffer, vaultJson: string, exportPassword?: string): Promise<string>;
  importVaultKeyPayload(raw: Buffer, exportPassword?: string): Promise<ImportedVaultKey>;
}

let cached: RustCoreBindings | undefined;

/**
 * Loads the optional Rust implementation without switching any production
 * call sites. Missing or incompatible native binaries fail explicitly.
 */
export function loadRustCore(): RustCoreBindings {
  if (cached) return cached;
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error(
      'TeleVault Rust Core native module is not built for ' + process.platform + '-' + process.arch + '.',
    );
  }

  const filename = 'televault-node.win32-x64-msvc.node';
  const electronProcess = process as NodeJS.Process & {
    resourcesPath?: string;
    defaultApp?: boolean;
  };
  const isPackagedElectron = Boolean(process.versions.electron) && !electronProcess.defaultApp;
  const nativePath = isPackagedElectron && electronProcess.resourcesPath
    ? path.join(electronProcess.resourcesPath, 'vendor', 'televault-node', filename)
    : path.resolve(__dirname, '..', '..', 'vendor', 'televault-node', filename);

  let native: RustCoreBindings;
  try {
    native = require(nativePath) as RustCoreBindings;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error('Unable to load TeleVault Rust Core at ' + nativePath + ': ' + detail, { cause: error });
  }

  const required: Array<keyof RustCoreBindings> = [
    'coreVersion', 'NativeRuntime', 'NativeTransferControl', 'NativeTransportBridge', 'NativeTransferExecutor', 'deriveMasterKey', 'generateFileKey',
    'createKeyCheck', 'verifyKeyCheck', 'wrapFileKey', 'unwrapFileKey',
    'encryptBlock', 'decryptBlock', 'encryptIndexPayload', 'decryptIndexPayload',
    'exportVaultKeyPayload', 'importVaultKeyPayload',
  ];
  const missing = required.filter((name) => !(name in native));
  if (missing.length) {
    throw new Error('TeleVault Rust Core ABI mismatch; missing exports: ' + missing.join(', '));
  }

  cached = native;
  return native;
}
