'use strict';

// Telegram API credentials (api_id / api_hash from my.telegram.org).
// Priority: 1) user-saved config (config.json encrypted via safeStorage)
//           2) TELEVAULT_API_ID / TELEVAULT_API_HASH environment variables
//           3) TELEDISCO_API_ID / TELEDISCO_API_HASH legacy fallback

const brand = require('./brand');

const API_ID_PATTERN = /^\d+$/;
const API_HASH_PATTERN = /^[a-f0-9]{32}$/;

class ApiCredentials {
  constructor(apiId, apiHash, source = null) {
    this.apiId = apiId;
    this.apiHash = apiHash;
    this.source = source;
  }

  static validate(apiId, apiHash) {
    const id = String(apiId || '').trim();
    const hash = String(apiHash || '').trim().toLowerCase();

    if (!API_ID_PATTERN.test(id) || Number(id) <= 0) {
      throw new Error('api_id inválido: informe apenas dígitos obtidos em my.telegram.org.');
    }
    if (!API_HASH_PATTERN.test(hash)) {
      throw new Error('api_hash inválido: informe os 32 caracteres hexadecimais obtidos em my.telegram.org.');
    }

    return new ApiCredentials(id, hash);
  }

  static tryParse(apiId, apiHash) {
    try {
      return ApiCredentials.validate(apiId, apiHash);
    } catch {
      return null;
    }
  }

  withSource(source) {
    return {
      apiId: this.apiId,
      apiHash: this.apiHash,
      source,
    };
  }
}

class ApiCredentialsStore {
  constructor(options = {}) {
    this._primaryPrefix = options.envPrefix || brand.envPrefix || 'TELEVAULT';
    this._legacyPrefix = options.legacyEnvPrefix || brand.legacyEnvPrefix || 'TELEDISCO';
    this._env = options.env || process.env;
  }

  validate(apiId, apiHash) {
    const credentials = ApiCredentials.validate(apiId, apiHash);
    return { apiId: credentials.apiId, apiHash: credentials.apiHash };
  }

  resolve(config) {
    const fromConfig = this._resolveFromConfig(config);
    if (fromConfig) return fromConfig;

    return this._resolveFromEnvironment();
  }

  _resolveFromConfig(config) {
    if (!config || !config.apiId || !config.apiHash) return null;

    const credentials = ApiCredentials.tryParse(config.apiId, config.apiHash);
    if (!credentials) return null;

    return credentials.withSource('config');
  }

  _resolveFromEnvironment() {
    const prefixes = [this._primaryPrefix, this._legacyPrefix];
    return prefixes.map((prefix) => this._resolveByPrefix(prefix)).find(Boolean) || null;
  }

  _resolveByPrefix(prefix) {
    const apiId = this._env[`${prefix}_API_ID`];
    const apiHash = this._env[`${prefix}_API_HASH`];
    const credentials = ApiCredentials.tryParse(apiId, apiHash);
    if (!credentials) return null;

    return credentials.withSource('env');
  }
}

const defaultStore = new ApiCredentialsStore();

function validateApiCredentials(apiId, apiHash) {
  return defaultStore.validate(apiId, apiHash);
}

function resolveApiCredentials(config) {
  return defaultStore.resolve(config);
}

module.exports = {
  ApiCredentials,
  ApiCredentialsStore,
  validateApiCredentials,
  resolveApiCredentials,
  // Compatibility aliases
  obterCredenciaisApi: resolveApiCredentials,
  validarCredenciaisApi: validateApiCredentials,
  lerChaveEmbutida: resolveApiCredentials,
};
