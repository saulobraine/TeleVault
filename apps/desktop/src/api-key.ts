'use strict';

// Telegram API credentials (api_id / api_hash from my.telegram.org).
// Priority: 1) user-saved config (config.json encrypted via safeStorage)
//           2) TELEVAULT_API_ID / TELEVAULT_API_HASH environment variables
//           3) TELEDISCO_API_ID / TELEDISCO_API_HASH legacy fallback

import brand = require('./brand');

const API_ID_PATTERN = /^\d+$/;
const API_HASH_PATTERN = /^[a-f0-9]{32}$/;

export interface ApiCredentialsSource {
  apiId: string;
  apiHash: string;
  source: 'config' | 'env';
}

class ApiCredentials {
  constructor(
    public readonly apiId: string,
    public readonly apiHash: string,
    public readonly source: string | null = null,
  ) {}

  static validate(apiId: string | number | null | undefined, apiHash: string | null | undefined): ApiCredentials {
    const id = String(apiId ?? '').trim();
    const hash = String(apiHash ?? '').trim().toLowerCase();

    if (!API_ID_PATTERN.test(id) || Number(id) <= 0) {
      throw new Error('api_id inválido: informe apenas dígitos obtidos em my.telegram.org.');
    }
    if (!API_HASH_PATTERN.test(hash)) {
      throw new Error('api_hash inválido: informe os 32 caracteres hexadecimais obtidos em my.telegram.org.');
    }

    return new ApiCredentials(id, hash);
  }

  static tryParse(apiId: unknown, apiHash: unknown): ApiCredentials | null {
    if (typeof apiId !== 'string' && typeof apiId !== 'number' && apiId !== null && apiId !== undefined) return null;
    if (typeof apiHash !== 'string' && apiHash !== null && apiHash !== undefined) return null;
    try {
      return ApiCredentials.validate(apiId, apiHash);
    } catch {
      return null;
    }
  }

  withSource(source: 'config' | 'env'): ApiCredentialsSource {
    return {
      apiId: this.apiId,
      apiHash: this.apiHash,
      source,
    };
  }
}

class ApiCredentialsStore {
  private readonly _primaryPrefix: string;
  private readonly _legacyPrefix: string;
  private readonly _env: NodeJS.ProcessEnv;

  constructor(options: { envPrefix?: string; legacyEnvPrefix?: string; env?: NodeJS.ProcessEnv } = {}) {
    this._primaryPrefix = options.envPrefix || brand.envPrefix || 'TELEVAULT' || 'TELEVAULT';
    this._legacyPrefix = options.legacyEnvPrefix || brand.legacyEnvPrefix || 'TELEDISCO' || 'TELEDISCO';
    this._env = options.env || process.env;
  }

  validate(apiId: unknown, apiHash: unknown): { apiId: string; apiHash: string } {
    const id = typeof apiId === 'string' || typeof apiId === 'number' ? apiId : String(apiId ?? '');
    const hash = typeof apiHash === 'string' ? apiHash : String(apiHash ?? '');
    const credentials = ApiCredentials.validate(id, hash);
    return { apiId: credentials.apiId, apiHash: credentials.apiHash };
  }

  resolve(config: Record<string, unknown> | null | undefined): ApiCredentialsSource | null {
    const fromConfig = this._resolveFromConfig(config);
    if (fromConfig) return fromConfig;

    return this._resolveFromEnvironment();
  }

  private _resolveFromConfig(config: Record<string, unknown> | null | undefined): ApiCredentialsSource | null {
    if (!config || !config.apiId || !config.apiHash) return null;

    const credentials = ApiCredentials.tryParse(config.apiId, config.apiHash);
    if (!credentials) return null;

    return credentials.withSource('config');
  }

  private _resolveFromEnvironment(): ApiCredentialsSource | null {
    const prefixes = [this._primaryPrefix, this._legacyPrefix];
    return prefixes.map((prefix) => this._resolveByPrefix(prefix)).find(Boolean) || null;
  }

  private _resolveByPrefix(prefix: string): ApiCredentialsSource | null {
    const apiId = this._env[`${prefix}_API_ID`];
    const apiHash = this._env[`${prefix}_API_HASH`];
    const credentials = ApiCredentials.tryParse(apiId, apiHash);
    if (!credentials) return null;

    return credentials.withSource('env');
  }
}

const defaultStore = new ApiCredentialsStore();

export function validateApiCredentials(apiId: unknown, apiHash: unknown): { apiId: string; apiHash: string } {
  return defaultStore.validate(apiId, apiHash);
}

export function resolveApiCredentials(config: Record<string, unknown> | null | undefined): ApiCredentialsSource | null {
  return defaultStore.resolve(config);
}

// Compatibility aliases
export const obterCredenciaisApi = resolveApiCredentials;
export const validarCredenciaisApi = validateApiCredentials;
export const lerChaveEmbutida = resolveApiCredentials;

export { ApiCredentials, ApiCredentialsStore };