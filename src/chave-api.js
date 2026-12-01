'use strict';
// Credenciais da API do Telegram (api_id / api_hash de my.telegram.org).
// Prioridade: 1) configuração salva pelo usuário (config.json cifrado via safeStorage)
//             2) variáveis de ambiente TELEVAULT_API_ID / TELEVAULT_API_HASH
//             3) fallback TELEDISCO_API_ID / TELEDISCO_API_HASH
const brand = require('./brand');

function validarCredenciaisApi(apiId, apiHash) {
  const id = String(apiId || '').trim();
  const hash = String(apiHash || '').trim().toLowerCase();
  if (!/^\d+$/.test(id) || Number(id) <= 0) {
    throw new Error('api_id inválido: informe apenas dígitos obtidos em my.telegram.org.');
  }
  if (!/^[a-f0-9]{32}$/.test(hash)) {
    throw new Error('api_hash inválido: informe os 32 caracteres hexadecimais obtidos em my.telegram.org.');
  }
  return { apiId: id, apiHash: hash };
}

function credenciaisValidas(apiId, apiHash) {
  try {
    return validarCredenciaisApi(apiId, apiHash);
  } catch {
    return null;
  }
}

function obterCredenciaisApi(config) {
  if (config && config.apiId && config.apiHash) {
    const c = credenciaisValidas(config.apiId, config.apiHash);
    if (c) return { ...c, source: 'config' };
  }

  const p = brand.envPrefix || 'TELEVAULT';
  const legacy = brand.legacyEnvPrefix || 'TELEDISCO';

  const envMain = credenciaisValidas(process.env[`${p}_API_ID`], process.env[`${p}_API_HASH`]);
  if (envMain) return { ...envMain, source: 'env' };

  const envLegacy = credenciaisValidas(process.env[`${legacy}_API_ID`], process.env[`${legacy}_API_HASH`]);
  if (envLegacy) return { ...envLegacy, source: 'env' };

  return null;
}

function lerChaveEmbutida(config) {
  return obterCredenciaisApi(config);
}

module.exports = { obterCredenciaisApi, validarCredenciaisApi, lerChaveEmbutida };
