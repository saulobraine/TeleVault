'use strict';
// Atualização automática via GitHub Releases (electron-updater).
const brand = require('./brand');

let _autoUpdater = null;
function getAutoUpdater() {
  if (!_autoUpdater) {
    _autoUpdater = require('electron-updater').autoUpdater;
  }
  return _autoUpdater;
}

let _app = null;
let _onStatus = () => {};
let _log = () => {};
let _currentStatus = { state: 'idle', version: null, error: null };
let _initialized = false;
let _unavailable = false;
let _repoVerificado = null; // null = ainda não verificado; true/false = resultado

function emitStatus(patch) {
  _currentStatus = {
    state: patch.state || 'idle',
    version: patch.version ?? null,
    error: patch.error ?? null,
  };
  _onStatus(_currentStatus);
}

// Nunca expor corpo HTML gigante do GitHub: remove tags, colapsa espaços e
// limita a mensagem para a UI/log.
function sanitizarErro(err) {
  let raw = '';
  try {
    raw = err && typeof err === 'object' && 'message' in err
      ? String(err.message)
      : String(err == null ? '' : err);
  } catch { raw = ''; }
  let msg = raw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  if (!msg) msg = 'Falha ao verificar atualizações.';
  return msg.length > 200 ? `${msg.slice(0, 197).trimEnd()}...` : msg;
}

function erroIndisponivel(err) {
  if (!err) return false;
  const status = Number(err.statusCode || err.status || (err.response && err.response.statusCode) || 0);
  if (status === 404) return true;
  const msg = String(err.message || err);
  return /\b404\b/.test(msg) && /(release|repository|reposit[oó]rio|releases\.atom|not found|github)/i.test(msg);
}

function repositorioPublicado() {
  let pub;
  try { pub = require('../package.json').build && require('../package.json').build.publish; } catch { return null; }
  const itens = Array.isArray(pub) ? pub : [pub];
  for (const p of itens) {
    if (!p) continue;
    if (typeof p === 'string') {
      const m = p.match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+)/i);
      if (m) return { owner: m[1], repo: m[2].replace(/\.git$/i, '') };
    } else if (p.provider === 'github' && p.owner && p.repo) {
      return { owner: String(p.owner), repo: String(p.repo) };
    }
  }
  return null;
}

async function repositorioExiste(owner, repo) {
  if (typeof fetch !== 'function') return true;
  const versao = _app && typeof _app.getVersion === 'function' ? _app.getVersion() : brand.appVersion;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 6000) : null;
  try {
    const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      headers: {
        'User-Agent': `${brand.appName}/${versao}`,
        Accept: 'application/vnd.github+json',
      },
      signal: ctrl ? ctrl.signal : undefined,
    });
    // 403/429 (rate limit) ou 5xx: não é possível afirmar que o repo sumiu,
    // então deixa o electron-updater decidir. 404 é definitivo.
    return res.status !== 404;
  } catch (e) {
    _log(`Pré-checagem do repositório de atualizações falhou: ${sanitizarErro(e)}`);
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function marcarIndisponivel(motivo) {
  _unavailable = true;
  emitStatus({ state: 'unavailable' });
  _log(`Atualizações desativadas: ${motivo}`);
}

function tratarErroAtualizacao(err) {
  if (erroIndisponivel(err)) {
    marcarIndisponivel('repositório/release feed não encontrado (404).');
    return;
  }
  const message = sanitizarErro(err);
  emitStatus({ state: 'error', error: message });
  _log(`Falha na verificação de atualização automática: ${message}`);
}

async function verificarAtualizacoes() {
  if (_unavailable) return _currentStatus;
  emitStatus({ state: 'checking' });
  if (!_app || !_app.isPackaged) {
    setTimeout(() => {
      if (_currentStatus.state === 'checking') {
        emitStatus({ state: 'idle' });
      }
    }, 500);
    return _currentStatus;
  }

  if (_repoVerificado === null) {
    const rep = repositorioPublicado();
    _repoVerificado = rep ? await repositorioExiste(rep.owner, rep.repo) : true;
    if (_repoVerificado === false) {
      marcarIndisponivel(`repositório ${rep.owner}/${rep.repo} não encontrado (404).`);
      return _currentStatus;
    }
  }
  if (_unavailable) return _currentStatus;

  try {
    await getAutoUpdater().checkForUpdatesAndNotify();
  } catch (err) {
    tratarErroAtualizacao(err);
  }
  return _currentStatus;
}

function installUpdate() {
  if (_unavailable) return;
  getAutoUpdater().quitAndInstall();
}

async function checkForUpdates() {
  return verificarAtualizacoes();
}

function initAutoUpdater({ app, Notification, log, onStatus } = {}) {
  _app = app || null;
  _log = typeof log === 'function' ? log : () => {};
  _onStatus = typeof onStatus === 'function' ? onStatus : () => {};

  if (_initialized) return;
  _initialized = true;

  try {
    const autoUpdater = getAutoUpdater();
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      if (!_unavailable) emitStatus({ state: 'checking' });
    });

    autoUpdater.on('update-available', (info) => {
      const version = info && info.version ? info.version : null;
      emitStatus({ state: 'downloading', version });
      _log(`Nova versão do ${brand.appName} disponível (v${version}). Baixando atualização automaticamente...`);
    });

    autoUpdater.on('update-not-available', () => {
      emitStatus({ state: 'idle' });
    });

    autoUpdater.on('update-downloaded', (info) => {
      const version = info && info.version ? info.version : null;
      emitStatus({ state: 'downloaded', version });
      _log(`Atualização v${version} baixada e pronta para instalação. Será aplicada ao reiniciar o ${brand.appName}.`);
      if (Notification && typeof Notification.isSupported === 'function' && Notification.isSupported()) {
        new Notification({
          title: `${brand.appName} - Atualização Pronta`,
          body: `A versão v${version} foi baixada. Reinicie para aplicar.`,
        }).show();
      }
    });

    autoUpdater.on('error', (err) => {
      tratarErroAtualizacao(err);
    });

    if (_app && _app.isPackaged) {
      verificarAtualizacoes().catch((err) => tratarErroAtualizacao(err));
    }
  } catch (err) {
    tratarErroAtualizacao(err);
    _log(`Não foi possível inicializar o auto-updater: ${sanitizarErro(err)}`);
  }
}

module.exports = { initAutoUpdater, checkForUpdates, installUpdate, sanitizarErro, repositorioExiste };
