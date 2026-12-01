'use strict';
// Liga tudo: Telegram + índice + cofre criptográfico + servidor local + montagem da unidade.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const brand = require('./brand');
const cryptoMod = require('./crypto');
const { IndexStore } = require('./index-store');
const { TelegramStorage } = require('./telegram');
const { DriveServer } = require('./webdav');
const { Mounter, winfspInstalled, freeLetters } = require('./mount');
const { obterCredenciaisApi, validarCredenciaisApi } = require('./chave-api');
const QRCode = require('qrcode');
const { importarConversas, mesclarIndices } = require('./sync');
const { Pastas } = require('./pastas');
const { Miniaturas } = require('./miniaturas');

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  const temMais = s.startsWith('+') || s.startsWith('00');
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (!temMais) { d = d.replace(/^0+/, ''); if (d.length === 10 || d.length === 11) d = '55' + d; }
  if (d.startsWith('55')) {
    d = '55' + d.slice(2).replace(/^0+/, '');
    const resto = d.slice(2);
    if (resto.length !== 10 && resto.length !== 11) throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
  }
  if (d.length < 8) throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
  return '+' + d;
}

const comTempo = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('tempo esgotado')), ms))]);

function isDecryptError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (code === 'ERR_OSSL_EVP_BAD_DECRYPT' || code === 'DECRYPT_FAILED' || code.startsWith('ERR_CRYPTO_')) {
    return true;
  }
  const msg = String(err.message || '');
  return /unable to authenticate data|unsupported state|bad decrypt|auth(?:entication)?\s*tag|decifr|decrypt|chave incompat|payload de índice truncado|cabeçalho de índice inválido/i.test(msg);
}

function sanitizeVaultMeta(vm) {
  if (!vm || typeof vm !== 'object' || Array.isArray(vm)) return null;
  const rawSp = vm.scryptParams && typeof vm.scryptParams === 'object' ? vm.scryptParams : null;
  const sp = rawSp
    ? { N: Number(rawSp.N), r: Number(rawSp.r), p: Number(rawSp.p) }
    : { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
  if (!Number.isInteger(sp.N) || sp.N <= 0 || !Number.isInteger(sp.r) || sp.r <= 0 || !Number.isInteger(sp.p) || sp.p <= 0) {
    sp.N = cryptoMod.DEFAULT_SCRYPT_PARAMS.N;
    sp.r = cryptoMod.DEFAULT_SCRYPT_PARAMS.r;
    sp.p = cryptoMod.DEFAULT_SCRYPT_PARAMS.p;
  }
  const toStr = (v) => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('base64') : '');
  const rawKc = vm.keyCheck && typeof vm.keyCheck === 'object' && !Array.isArray(vm.keyCheck) ? vm.keyCheck : null;
  const keyCheck = rawKc
    ? { v: rawKc.v ?? 1, iv: toStr(rawKc.iv), tag: toStr(rawKc.tag), ct: toStr(rawKc.ct) }
    : null;
  return {
    v: vm.v ?? 1,
    salt: toStr(vm.salt),
    scryptParams: sp,
    keyCheck,
    updatedAt: Number.isFinite(vm.updatedAt) ? vm.updatedAt : Date.now(),
  };
}

class Engine {
  /**
   * @param {object} o
   * @param {string} o.dataDir  pasta de dados (índice, cache, temporários)
   * @param {string} o.rclonePath
   * @param {(cfg:object)=>void} o.saveConfig  persiste config (segredos já cifrados pelo main)
   * @param {object} o.config   config atual {apiId, apiHash, session, masterKey, vault, channel, letter, cacheSizeGB, lastBackupMsgId, pastasCanais}
   * @param {boolean} [o.canRememberKey]  se DPAPI/safeStorage está disponível para lembrar masterKey
   */
  constructor({ dataDir, rclonePath, config, saveConfig, log, onState, canRememberKey }) {
    this.dataDir = dataDir;
    this.config = config || {};
    this.saveConfig = saveConfig || (() => {});
    this.canRememberKey = !!canRememberKey;
    this.logLines = [];
    this.log = (...a) => {
      const line = `[${new Date().toLocaleTimeString('pt-BR')}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      this.logLines.push(line); if (this.logLines.length > 300) this.logLines.shift();
      if (log) log(line);
      this._emit();
    };
    this.onState = onState || (() => {});
    this.tg = null;
    this.index = new IndexStore(path.join(dataDir, brand.localIndexFileName));
    this.server = null;
    this.mounter = new Mounter({ rclonePath, cacheDir: path.join(dataDir, 'cache'), log: this.log });
    this.mounter.onUnexpectedExit = () => { this.miniaturas.parar(); this.log('A unidade foi desmontada inesperadamente.'); this._emit(); };
    this.miniaturas = new Miniaturas({ dir: dataDir, index: this.index, letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null), log: this.log, onChange: () => this._emit() });
    this.user = null;
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';
    this._backupTimer = null;
    this._backingUp = false;
    this._masterKey = null; // mantida exclusivamente em RAM
    this._vaultEpoch = 1;
    this._pendingRememberedKey = null;
    this._remoteLockedIndex = null;
    this.index.load();
    this._initRememberedVault();
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); };
    this.pastas = new Pastas(this);
  }

  _initRememberedVault() {
    if (!this.config.masterKey) return;
    try {
      const candidate = Buffer.from(String(this.config.masterKey), 'base64');
      if (candidate.length !== cryptoMod.KEY_SIZE) {
        candidate.fill(0);
        delete this.config.masterKey;
        return;
      }
      const vaultMeta = this.index.meta.vault || this.config.vault;
      if (vaultMeta && vaultMeta.keyCheck) {
        if (cryptoMod.verifyMasterKey(candidate, vaultMeta.keyCheck)) {
          this._masterKey = candidate;
        } else {
          candidate.fill(0);
          delete this.config.masterKey;
          this.saveConfig(this.config);
        }
      } else {
        this._pendingRememberedKey = candidate;
      }
    } catch {
      delete this.config.masterKey;
    }
  }

  vaultStatus() {
    if (this._masterKey) return 'desbloqueado';
    if (this._remoteLockedIndex || this.index.meta.vault || this.config.vault) return 'bloqueado';
    return 'sem-cofre';
  }

  _applyRememberOption(masterKey, remember) {
    if (remember === undefined) return;
    if (remember) {
      if (!this.canRememberKey) {
        throw new Error('Armazenamento seguro (DPAPI) indisponível neste ambiente para lembrar a chave.');
      }
      this.config.masterKey = masterKey.toString('base64');
    } else {
      delete this.config.masterKey;
    }
  }

  async vaultConfigurar({ password, remember } = {}) {
    if (this.vaultStatus() !== 'sem-cofre') {
      throw new Error('O cofre já está configurado.');
    }
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('Informe uma senha mestra não vazia.');
    }
    const salt = cryptoMod.generateSalt();
    const scryptParams = { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
    const masterKey = await cryptoMod.deriveMasterKey(password, salt, scryptParams);
    const keyCheck = cryptoMod.createKeyCheck(masterKey);
    const vaultMeta = {
      v: 1,
      salt: salt.toString('base64'),
      scryptParams,
      keyCheck,
      updatedAt: Date.now(),
    };
    this.index.meta.vault = vaultMeta;
    this.config.vault = vaultMeta;
    this._masterKey = masterKey;
    this._applyRememberOption(masterKey, !!remember);
    this.saveConfig(this.config);
    this.index.changed();
    this.index.saveNow();
    if (this.tg && this.tg.peer) this.backupNow().catch((e) => this.log('Backup inicial do cofre falhou:', e.message));
    this.log('Cofre configurado e desbloqueado.');
    this._emit();
    if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
    return this.state().vault;
  }

  async vaultDesbloquear({ password, remember } = {}) {
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('Informe a senha mestra.');
    }

    if (this._remoteLockedIndex) {
      const remote = this._remoteLockedIndex;
      const kdf = remote.kdf || this.config.vault || this.index.meta.vault;
      if (!kdf || !kdf.salt) {
        throw new Error('Parâmetros KDF do índice remoto não encontrados.');
      }
      const epochBefore = this._vaultEpoch;
      const salt = Buffer.from(kdf.salt, 'base64');
      const candidate = await cryptoMod.deriveMasterKey(password, salt, kdf.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS);
      if (this._vaultEpoch !== epochBefore) {
        candidate.fill(0);
        throw new Error('Desbloqueio cancelado: o cofre foi bloqueado durante a operação.');
      }
      let data;
      try {
        data = cryptoMod.decryptIndexPayload(candidate, remote.rawBuf);
      } catch {
        candidate.fill(0);
        throw new Error('Senha mestra incorreta.');
      }
      if (data.meta?.vault?.keyCheck && !cryptoMod.verifyMasterKey(candidate, data.meta.vault.keyCheck)) {
        candidate.fill(0);
        throw new Error('Falha na verificação da chave mestra.');
      }
      if (this._masterKey) this._masterKey.fill(0);
      this._masterKey = candidate;
      this._remoteLockedIndex = null;
      this.index.fromJSON(data);
      this.index.saveNow();
      this._gravarBase(data);
      this.config.lastBackupMsgId = remote.msgId;
      if (data.meta?.vault) this.config.vault = data.meta.vault;
      this._applyRememberOption(candidate, remember);
      this.saveConfig(this.config);
      this.log(`Cofre desbloqueado e índice restaurado (${this.index.stats().files} arquivos).`);
      this._emit();
      if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
      return this.state().vault;
    }

    const vaultMeta = this.index.meta.vault || this.config.vault;
    if (!vaultMeta || !vaultMeta.salt || !vaultMeta.keyCheck) {
      throw new Error('Cofre ainda não configurado.');
    }
    const epochBefore = this._vaultEpoch;
    const salt = Buffer.from(vaultMeta.salt, 'base64');
    const candidate = await cryptoMod.deriveMasterKey(password, salt, vaultMeta.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS);
    if (this._vaultEpoch !== epochBefore) {
      candidate.fill(0);
      throw new Error('Desbloqueio cancelado: o cofre foi bloqueado durante a operação.');
    }
    if (!cryptoMod.verifyMasterKey(candidate, vaultMeta.keyCheck)) {
      candidate.fill(0);
      throw new Error('Senha mestra incorreta.');
    }
    if (this._masterKey) this._masterKey.fill(0);
    this._masterKey = candidate;
    this._applyRememberOption(candidate, remember);
    this.saveConfig(this.config);
    this.log('Cofre desbloqueado.');
    this._emit();
    if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
    return this.state().vault;
  }

  async vaultBloquear() {
    this._vaultEpoch++;
    if (this._masterKey) {
      this._masterKey.fill(0);
      this._masterKey = null;
    }
    if (this._pendingRememberedKey) {
      this._pendingRememberedKey.fill(0);
      this._pendingRememberedKey = null;
    }
    delete this.config.masterKey;
    if (this.mounter.letter) {
      await this.unmount().catch(() => {});
    }
    this.saveConfig(this.config);
    this.log('Cofre bloqueado.');
    this._emit();
    return this.state().vault;
  }

  async vaultTrocarSenha({ currentPassword, newPassword, remember } = {}) {
    if (this.server && this.server.active && this.server.active.size > 0) {
      throw new Error('Há transferências em andamento. Aguarde concluir antes de trocar a senha mestra.');
    }
    if (this._remoteLockedIndex) {
      throw new Error('Desbloqueie o cofre antes de trocar a senha mestra.');
    }
    const vaultMeta = this.index.meta.vault || this.config.vault;
    if (!vaultMeta || !vaultMeta.salt || !vaultMeta.keyCheck) {
      throw new Error('Cofre ainda não configurado.');
    }
    if (typeof currentPassword !== 'string' || !currentPassword.length) {
      throw new Error('Informe a senha mestra atual.');
    }
    if (typeof newPassword !== 'string' || !newPassword.length) {
      throw new Error('Informe a nova senha mestra.');
    }

    const startEpoch = this._vaultEpoch;
    const oldSalt = Buffer.from(vaultMeta.salt, 'base64');
    const oldKey = await cryptoMod.deriveMasterKey(currentPassword, oldSalt, vaultMeta.scryptParams || cryptoMod.DEFAULT_SCRYPT_PARAMS);
    try {
      if (this._vaultEpoch !== startEpoch) {
        throw new Error('Operação cancelada: o cofre foi bloqueado.');
      }
      if (!cryptoMod.verifyMasterKey(oldKey, vaultMeta.keyCheck)) {
        throw new Error('Senha mestra atual incorreta.');
      }

      const newSalt = cryptoMod.generateSalt();
      const newParams = { ...cryptoMod.DEFAULT_SCRYPT_PARAMS };
      const newKey = await cryptoMod.deriveMasterKey(newPassword, newSalt, newParams);

      const prevVaultMeta = this.index.meta.vault;
      const prevConfig = { ...this.config };
      const prevWraps = [];
      let mutated = false;
      let configSaved = false;
      let committed = false;

      try {
        if (this._vaultEpoch !== startEpoch) {
          throw new Error('Operação cancelada: o cofre foi bloqueado.');
        }
        if (this.server && this.server.active && this.server.active.size > 0) {
          throw new Error('Há transferências em andamento. Aguarde concluir antes de trocar a senha mestra.');
        }

        const rewrapped = [];
        for (const [k, node] of this.index.nodes.entries()) {
          if (node.type === 'file' && node.wrappedKey) {
            const fileKey = cryptoMod.unwrapFileKey(oldKey, node.wrappedKey, node.fileId);
            try {
              rewrapped.push([k, cryptoMod.wrapFileKey(newKey, fileKey, node.fileId)]);
            } finally {
              fileKey.fill(0);
            }
          }
        }

        const newKeyCheck = cryptoMod.createKeyCheck(newKey);
        const newVaultMeta = {
          v: 1,
          salt: newSalt.toString('base64'),
          scryptParams: newParams,
          keyCheck: newKeyCheck,
          updatedAt: Date.now(),
        };

        mutated = true;
        for (const [k, newWrapped] of rewrapped) {
          const node = this.index.nodes.get(k);
          if (node) {
            prevWraps.push([k, node.wrappedKey]);
            node.wrappedKey = newWrapped;
          }
        }
        this.index.meta.vault = newVaultMeta;
        this.config.vault = newVaultMeta;

        if (remember !== undefined) {
          this._applyRememberOption(newKey, !!remember);
        } else if (prevConfig.masterKey) {
          this._applyRememberOption(newKey, true);
        }

        this.saveConfig(this.config);
        configSaved = true;
        this.index.saveNow();

        const prevMasterKey = this._masterKey;
        this._vaultEpoch++;
        this._masterKey = newKey;
        committed = true;
        if (prevMasterKey && prevMasterKey !== newKey) prevMasterKey.fill(0);

        this.index.changed();
        if (this.tg && this.tg.peer) await this.backupNow();
        this.log(`Senha mestra alterada (${rewrapped.length} chave(s) de arquivo re-embrulhada(s)).`);
        this._emit();
        return this.state().vault;
      } catch (e) {
        if (!committed) {
          if (mutated) {
            for (const [k, oldWrapped] of prevWraps) {
              const node = this.index.nodes.get(k);
              if (node) node.wrappedKey = oldWrapped;
            }
            this.index.meta.vault = prevVaultMeta;
            this.config = prevConfig;
            if (configSaved) {
              try { this.saveConfig(prevConfig); } catch {}
            }
          }
          if (this._masterKey !== newKey) newKey.fill(0);
        }
        throw e;
      }
    } finally {
      oldKey.fill(0);
    }
  }

  async vaultExportarPayload(exportPassword) {
    if (!this._masterKey) {
      throw new Error('Desbloqueie o cofre antes de exportar a chave.');
    }
    const vaultMeta = this.index.meta.vault || this.config.vault;
    if (!vaultMeta || !vaultMeta.keyCheck) {
      throw new Error('Cofre ainda não configurado.');
    }
    const epochBefore = this._vaultEpoch;
    const keyCopy = Buffer.from(this._masterKey);
    try {
      const json = await cryptoMod.exportVaultKeyPayload(keyCopy, vaultMeta, exportPassword);
      if (this._vaultEpoch !== epochBefore || !this._masterKey) {
        throw new Error('Exportação cancelada: o cofre foi bloqueado durante a operação.');
      }
      return { json, encrypted: typeof exportPassword === 'string' && exportPassword.length > 0 };
    } finally {
      keyCopy.fill(0);
    }
  }

  async vaultImportarPayload({ rawText, exportPassword, remember } = {}) {
    if (!rawText || (typeof rawText !== 'string' && !Buffer.isBuffer(rawText))) {
      throw new Error('Conteúdo de chave inválido.');
    }
    const epochBefore = this._vaultEpoch;
    const imported = await cryptoMod.importVaultKeyPayload(rawText, exportPassword);
    const importedKey = imported.masterKey;

    const prevConfig = { ...this.config };
    const prevIndexJson = this.index.toJSON();
    let indexMutated = false;
    let configMutated = false;
    let configSaved = false;
    let committed = false;

    try {
      if (this._vaultEpoch !== epochBefore) {
        throw new Error('Importação cancelada: o estado do cofre mudou durante a operação.');
      }

      if (this._remoteLockedIndex) {
        const remote = this._remoteLockedIndex;
        let data;
        try {
          data = cryptoMod.decryptIndexPayload(importedKey, remote.rawBuf);
        } catch {
          throw new Error('A chave importada não decifra o índice remoto deste cofre.');
        }
        if (data.meta?.vault?.keyCheck && !cryptoMod.verifyMasterKey(importedKey, data.meta.vault.keyCheck)) {
          throw new Error('A chave importada não corresponde ao verificador do cofre.');
        }
        const rawVaultMeta = data.meta?.vault || imported.vault;
        const vaultMeta = rawVaultMeta ? sanitizeVaultMeta(rawVaultMeta) : null;
        if (vaultMeta) {
          data = { ...data, meta: { ...(data.meta || {}), vault: vaultMeta } };
        }

        configMutated = true;
        this.config.lastBackupMsgId = remote.msgId;
        if (vaultMeta) this.config.vault = vaultMeta;
        this._applyRememberOption(importedKey, remember);
        this.saveConfig(this.config);
        configSaved = true;

        indexMutated = true;
        this.index.fromJSON(data);
        this.index.saveNow();
        this._gravarBase(data);

        const prevMasterKey = this._masterKey;
        this._masterKey = importedKey;
        this._remoteLockedIndex = null;
        committed = true;
        if (prevMasterKey && prevMasterKey !== importedKey) prevMasterKey.fill(0);

        this.log(`Chave importada, cofre desbloqueado e índice restaurado (${this.index.stats().files} arquivos).`);
        this._emit();
        if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
        return this.state().vault;
      }

      const statusAtual = this.vaultStatus();
      if (statusAtual !== 'sem-cofre') {
        const vaultMeta = this.index.meta.vault || this.config.vault;
        if (!vaultMeta || !vaultMeta.keyCheck || !cryptoMod.verifyMasterKey(importedKey, vaultMeta.keyCheck)) {
          throw new Error('A chave importada não corresponde a este cofre.');
        }

        configMutated = true;
        this._applyRememberOption(importedKey, remember);
        this.saveConfig(this.config);
        configSaved = true;

        const prevMasterKey = this._masterKey;
        this._masterKey = importedKey;
        committed = true;
        if (prevMasterKey && prevMasterKey !== importedKey) prevMasterKey.fill(0);

        this.log('Cofre desbloqueado via chave importada.');
        this._emit();
        if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
        return this.state().vault;
      }

      let vaultMeta = null;
      if (
        imported.vault &&
        typeof imported.vault.salt === 'string' &&
        imported.vault.salt.length > 0 &&
        imported.vault.keyCheck &&
        cryptoMod.verifyMasterKey(importedKey, imported.vault.keyCheck)
      ) {
        vaultMeta = sanitizeVaultMeta(imported.vault);
      } else {
        vaultMeta = sanitizeVaultMeta({
          v: 1,
          salt: cryptoMod.generateSalt().toString('base64'),
          scryptParams: { ...cryptoMod.DEFAULT_SCRYPT_PARAMS },
          keyCheck: cryptoMod.createKeyCheck(importedKey),
          updatedAt: Date.now(),
        });
      }

      configMutated = true;
      this.config.vault = vaultMeta;
      this._applyRememberOption(importedKey, !!remember);
      this.saveConfig(this.config);
      configSaved = true;

      indexMutated = true;
      this.index.meta.vault = vaultMeta;
      this.index.rev++;
      this.index.saveNow();

      const prevMasterKey = this._masterKey;
      this._masterKey = importedKey;
      committed = true;
      if (prevMasterKey && prevMasterKey !== importedKey) prevMasterKey.fill(0);

      if (this.index.onChange) this.index.onChange();
      if (this.tg && this.tg.peer) this.backupNow().catch((e) => this.log('Backup após importação falhou:', e.message));
      this.log('Cofre configurado e desbloqueado via chave importada.');
      this._emit();
      if (this.status === 'conectado' && this.onLoggedIn) this.onLoggedIn();
      return this.state().vault;
    } catch (e) {
      if (!committed) {
        if (indexMutated) {
          this.index.fromJSON(prevIndexJson);
        }
        if (configMutated) {
          this.config = prevConfig;
          if (configSaved) {
            try { this.saveConfig(prevConfig); } catch {}
          }
        }
        if (this._masterKey !== importedKey) importedKey.fill(0);
      }
      throw e;
    }
  }

  async refreshLetters() { this._letters = await freeLetters(this.mounter.letter); this._emit(); return this._letters; }

  _emit() { clearTimeout(this._emitT); this._emitT = setTimeout(() => this.onState(this.state()), 100); }

  state() {
    const s = this.index.stats();
    const api = this._api();
    const vs = this.vaultStatus();
    return {
      brand: {
        appName: brand.appName,
        tagline: brand.tagline,
        channelTitle: brand.channelTitle,
        volumeLabel: brand.volumeLabel,
      },
      vault: {
        status: vs,
        configured: vs !== 'sem-cofre',
        unlocked: vs === 'desbloqueado',
        remembered: !!this.config.masterKey,
        canRemember: this.canRememberKey,
        remoteLocked: !!this._remoteLockedIndex,
      },
      status: this.status,
      semRede: !!this._semRede,
      user: this.user,
      hasApi: !!api,
      apiId: api ? api.apiId : '',
      apiSource: api ? api.source : null,
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: this.config.channel.title } : null,
      mounted: this.mounter.letter ? { letter: this.mounter.letter, mode: this.mounter.mode } : null,
      letter: this.config.letter || 'T',
      cacheSizeGB: this.config.cacheSizeGB || 10,
      freeLetters: this._letters || [],
      winfsp: winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      stats: s,
      activity: this._atividadeVisivel(),
      log: this.logLines.slice(-80),
      dataDir: this.dataDir,
      sync: this._syncInfo(),
      previas: this.tg && this.tg.previas ? this.tg.previas.info() : null,
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas !== false },
    };
  }

  _atividadeVisivel() {
    if (!this.server) return [];
    const mini = this.miniaturas.atual ? this.miniaturas.atual.split('/').pop() : null;
    return [...this.server.active.values()].filter((a) => a.type !== 'baixando' || (a.name !== mini && a.done >= 8 * 1024 * 1024));
  }

  _newClient(session) {
    if (this.tg) this.tg.disconnect();
    const k = this._api();
    if (!k) throw new Error('Credenciais da API do Telegram (api_id/api_hash) não configuradas.');
    this.tg = new TelegramStorage({ apiId: k.apiId, apiHash: k.apiHash, session: session === undefined ? this.config.session : session, log: this.log, cacheDir: path.join(this.dataDir, 'previas') });
  }

  _api() {
    return obterCredenciaisApi(this.config);
  }

  setApiCredentials(apiId, apiHash) {
    const valid = validarCredenciaisApi(apiId, apiHash);
    this.config.apiId = valid.apiId;
    this.config.apiHash = valid.apiHash;
    this.saveConfig(this.config);
    this.log('Credenciais da API do Telegram salvas.');
    this._emit();
    return { apiId: valid.apiId };
  }

  // ---------- Login por QR Code ----------
  async startQr() {
    if (this._qrCancel) return;
    if (this.status === 'reconectando') return;
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const r = await this.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, color: { dark: '#04121a', light: '#ffffff' } });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
      await this._afterLogin();
      return r;
    } catch (e) {
      this.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const c = this._qrCancel;
    if (!c) return;
    c.cancelled = true;
    if (c.wake) c.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  async resume() {
    if (!this._api() || !this.config.session) { this.log(`Sem login salvo (API: ${this._api() ? 'ok' : 'falta'}, sessão: ${this.config.session ? 'ok' : 'vazia'}). Mostrando login.`); this.status = 'desconectado'; this._emit(); return false; }
    this.log('Entrando com o login salvo...');
    this.status = 'reconectando';
    this._emit();
    for (let t = 0; this.status === 'reconectando'; t++) {
      try {
        this._newClient();
        await comTempo(this.tg.connect(), 25000);
        const r = await comTempo(this.tg.sessaoValida(), 25000);
        if (r === false) {
          this.log('O Telegram encerrou esta sessão (removida em Dispositivos?). Entre de novo.');
          this.config.session = ''; this.saveConfig(this.config);
          this.status = 'desconectado'; this._emit();
          return false;
        }
        if (this.status !== 'reconectando') return false;
        await this._afterLogin();
        return true;
      } catch (e) {
        if (this.status !== 'reconectando') return false;
        const seg = Math.min(5 * (t + 1), 30);
        this._semRede = true;
        this.log(`Sem conexão com o Telegram (${e.errorMessage || e.message}). Tentando de novo em ${seg}s...`);
        this._emit();
        await new Promise((res) => { this._acordar = res; setTimeout(res, seg * 1000); });
      } finally { this._semRede = this.status === 'reconectando' && this._semRede; }
    }
    return false;
  }

  pararReconexao() {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._acordar) this._acordar();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    phone = normalizaTelefone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(phone);
    this.status = 'aguardando-codigo';
    this.log('Código enviado para', phone, r.viaApp ? '(no app do Telegram)' : '(por SMS)');
    this._emit();
    return r;
  }

  async signIn(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
    await this._afterLogin();
    return r;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  async _afterLogin() {
    this.qr = null;
    this.config.session = this.tg.sessionString();
    this.user = await comTempo(this.tg.me(), 30000);
    this.log('Conectado como', this.user.name || this.user.phone);
    const ch = await comTempo(this.tg.ensureChannel(this.config.channel), 60000);
    if (ch.created) this.log('Canal privado criado:', ch.title);
    else this.log('Usando canal:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || brand.channelTitle };
    this.saveConfig(this.config);
    await this._loadIndex(ch.created);
    this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    this._emit();
    if (this.onLoggedIn && this.vaultStatus() === 'desbloqueado') this.onLoggedIn();
  }

  async _loadIndex(fresh) {
    const hasLocal = this.index.load();
    if (fresh) {
      if (!hasLocal) this.index.saveNow();
      return;
    }
    const key = this._masterKey || this._pendingRememberedKey || null;
    try {
      const remoto = await this.tg.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null, key);
      if (remoto && remoto.locked) {
        this._remoteLockedIndex = remoto;
        this.log('Índice remoto criptografado. Desbloqueie o cofre para restaurar.');
        this._emit();
        return;
      }
      if (remoto && !remoto.igual) {
        if (!hasLocal) {
          this.index.fromJSON(remoto.data);
          this.index.saveNow();
          this._gravarBase(remoto.data);
          this.config.lastBackupMsgId = remoto.msgId;
          if (remoto.data.meta?.vault) this.config.vault = remoto.data.meta.vault;
          if (this._pendingRememberedKey && !this._masterKey) {
            const vm = this.index.meta.vault;
            if (vm && vm.keyCheck && cryptoMod.verifyMasterKey(this._pendingRememberedKey, vm.keyCheck)) {
              this._masterKey = this._pendingRememberedKey;
            } else {
              this._pendingRememberedKey.fill(0);
              delete this.config.masterKey;
            }
            this._pendingRememberedKey = null;
          }
          this.saveConfig(this.config);
          this.log(`Índice restaurado do Telegram (${this.index.stats().files} arquivos).`);
        } else {
          this._aplicarRemoto(remoto);
        }
      }
    } catch (e) {
      this.log('Não consegui ler o índice do canal:', e.message);
    }
    this.log(`Índice: ${this.index.stats().files} arquivos, ${this.index.stats().dirs} pastas.`);
  }

  // ---------- Vários computadores: o índice no canal é mesclado com o local ----------
  _arqBase() { return path.join(this.dataDir, brand.baseIndexFileName); }
  _lerBase() { try { return JSON.parse(fs.readFileSync(this._arqBase(), 'utf8')); } catch { return null; } }
  _gravarBase(json) { try { fs.writeFileSync(this._arqBase(), JSON.stringify(json)); } catch {} }

  _aplicarRemoto(remoto) {
    const { json, igualAoRemoto } = mesclarIndices(this._lerBase(), this.index.toJSON(), remoto.data);
    const antes = this.index.stats().files;
    this.index.fromJSON(json);
    this.index.saveNow();
    this._gravarBase(remoto.data);
    this.config.lastBackupMsgId = remoto.msgId;
    if (this.index.meta.vault) this.config.vault = this.index.meta.vault;
    this.saveConfig(this.config);
    if (!igualAoRemoto) this.index.changed();
    const depois = this.index.stats().files;
    this.log(`Mudanças de outro computador aplicadas (${depois - antes >= 0 ? '+' : ''}${depois - antes} arquivos).`);
    this._emit();
  }

  _serial(fn) {
    const r = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = r.catch(() => {});
    return r;
  }

  buscarMudancas() {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return false;
      const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId, this._masterKey);
      this._ultimaBusca = Date.now();
      if (!remoto || remoto.igual) { this._emit(); return false; }
      if (remoto.locked) {
        this._remoteLockedIndex = remoto;
        this._emit();
        return false;
      }
      this._aplicarRemoto(remoto);
      return true;
    });
  }

  // ---------- Sincronização com as conversas do Telegram ----------
  _syncInfo() {
    const sy = this.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    return {
      rodando: !!this._sync, progresso: this._syncProg || null, ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length, auto: this.config.syncAuto !== false, ultimaBusca: this._ultimaBusca || null,
      pastas: this.pastas.lista(),
      pastasCanais: this.config.pastasCanais === true,
    };
  }

  async listarConversas() {
    if (!this.tg) throw new Error('Conecte ao Telegram primeiro.');
    const pastaIds = new Set(Object.values(this.index.meta.pastas || {}).map((e) => String(e.ref.id)));
    const lista = (await this.tg.listarConversas()).filter((c) => !(c.ref.type === 'channel' && pastaIds.has(String(c.ref.id))));
    const salvas = this.index.meta.sync?.chats;
    for (const c of lista) {
      const s = salvas?.[c.key];
      c.on = s ? !!s.on : (!salvas && (c.kind === 'salvas' || c.criador));
      c.jaSincronizada = !!(s && s.lastId);
    }
    return lista;
  }

  salvarSync({ conversas, auto }) {
    const meta = this.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    if (auto !== undefined) { this.config.syncAuto = !!auto; this.saveConfig(this.config); }
    this.index.changed();
    return this._syncInfo();
  }

  sincronizar() {
    if (this._sync) return this._sync;
    this._sync = (async () => {
      try {
        await this.buscarMudancas().catch((e) => this.log('Não consegui buscar mudanças:', e.message));
        if (this.config.pastasCanais === true) {
          await this.cicloPastas(true).catch((e) => this.log('Pastas:', e.errorMessage || e.message));
        }
        const chats = Object.values(this.index.meta.sync?.chats || {}).filter((c) => c.on);
        if (!chats.length) { this.index.meta.sync = this.index.meta.sync || {}; this.index.meta.sync.ultimo = Date.now(); this.index.changed(); return 0; }
        this.log(`Sincronizando ${chats.length} conversa(s)...`);
        this._emit();
        const n = await importarConversas(this.tg, this.index, chats, {
          log: this.log,
          progresso: (pr) => { this._syncProg = pr; this._emit(); },
          cancelado: () => this._parando,
        });
        this.index.meta.sync.ultimo = Date.now();
        this.index.changed();
        this.log(`Sincronização concluída: ${n} arquivo(s) novo(s) na unidade (pasta Telegram).`);
        return n;
      } catch (e) {
        this.log('Falha na sincronização:', e.errorMessage || e.message);
        throw e;
      } finally { this._sync = null; this._syncProg = null; this._emit(); }
    })();
    return this._sync;
  }

  _iniciarTimers() {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => { if (!this._sync) this.buscarMudancas().catch((e) => this.log('Busca de mudanças falhou:', e.message)); }, 60 * 1000);
    const auto = () => { if (this.config.syncAuto !== false && this._syncInfo().marcadas) this.sincronizar().catch(() => {}); };
    this._tSync = setInterval(auto, 15 * 60 * 1000);
    this._tSync1 = setTimeout(auto, 20 * 1000);
    if (this.config.pastasCanais === true) {
      const pastas = () => { if (!this._sync) this.cicloPastas(false).catch((e) => this.log('Pastas:', e.errorMessage || e.message)); };
      this._tPastas = setInterval(pastas, 2 * 60 * 1000);
      this._tPastas1 = setTimeout(pastas, 10 * 1000);
    }
  }

  cicloPastas(completo) {
    if (this.config.pastasCanais !== true) return Promise.resolve();
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return;
      const meta = this.index.meta;
      if (!meta.pastasMigradas) {
        for (const n of this.index.list('/')) if (n.type === 'dir') { const t = this.pastas.topo(n.path); if (t) this.pastas.pendentes.add(t); }
        meta.pastasMigradas = true;
        this.index.changed();
      }
      await this.pastas.processarPendentes();
      await this.pastas.detectar();
      await this.pastas.importar();
      if (completo) await this.pastas.verificarApagados();
      this._emit();
    });
  }

  reativarPasta(chave) {
    const e = this.pastas.reativar(chave);
    this.log(`Pasta ${e.path} de volta na unidade (canal "${e.title}").`);
    if (this.config.pastasCanais === true) this.cicloPastas(false).catch(() => {});
    return this._syncInfo();
  }

  /** Apaga do Telegram as mensagens que nenhum arquivo usa mais (só nos canais do aplicativo). */
  async apagarOrfas(partes) { if (this.server && partes && partes.length) await this.server._deleteOrphans(partes); }

  _pararTimers() {
    this._parando = true;
    clearInterval(this._tBusca); clearInterval(this._tSync); clearTimeout(this._tSync1); clearInterval(this._tPastas); clearTimeout(this._tPastas1);
  }

  async _startServer() {
    if (this.server) return;
    this.token = crypto.randomBytes(24).toString('hex');
    const pa = this.pastas;
    const pastasOn = () => this.config.pastasCanais === true;
    this.server = new DriveServer({
      index: this.index,
      storage: this.tg,
      tmpDir: path.join(this.dataDir, 'temp'),
      token: this.token,
      log: this.log,
      onActivity: () => this._emit(),
      getMasterKey: () => this._masterKey,
      getVaultEpoch: () => this._vaultEpoch,
      ganchos: {
        canalPara: (p) => (pastasOn() ? pa.canalPara(p) : null),
        aoCriarPasta: (p) => { if (pastasOn()) pa.aoCriarPasta(p); },
        aoMover: (a, b, c) => { if (pastasOn()) pa.aoMover(a, b, c); },
        antesDeApagar: (p) => (pastasOn() ? pa.antesDeApagar(p) : false),
        aoListar: (arqs) => { if (this.tg) this.tg.preaquecer(arqs); this.miniaturas.priorizar(arqs); },
      },
    });
    await this.server.listen(0);
    this.log('Servidor local pronto na porta', this.server.port);
  }

  async mount(letter) {
    if (!this.server) throw new Error('Conecte ao Telegram primeiro.');
    if (this.vaultStatus() !== 'desbloqueado') {
      throw new Error(this.vaultStatus() === 'sem-cofre' ? 'Crie a senha mestra do cofre antes de montar a unidade.' : 'Desbloqueie o cofre antes de montar a unidade.');
    }
    if (this.mounter.letter) return this.state();
    if (letter) { this.config.letter = letter; this.saveConfig(this.config); }
    else {
      const livres = await freeLetters();
      const pref = this.config.letter || 'T';
      if (!livres.includes(pref) && livres.length) { this.config.letter = livres.includes('T') ? 'T' : livres[livres.length - 1]; this.saveConfig(this.config); }
    }
    const r = await this.mounter.mount({ letter: this.config.letter || 'T', port: this.server.port, token: this.token, label: brand.volumeLabel, cacheSizeGB: this.config.cacheSizeGB });
    this.status = 'montado';
    if (r.mode === 'rclone' && this.config.miniaturas !== false) this.miniaturas.iniciar();
    this.log(`Unidade ${r.letter}: montada (${r.mode === 'rclone' ? 'modo completo' : 'modo nativo'}).`);
    this._emit();
    return this.state();
  }

  async unmount() {
    this.miniaturas.parar();
    await this.mounter.unmount();
    if (this.status === 'montado') this.status = 'conectado';
    this.log('Unidade desmontada.');
    this._emit();
  }

  async limparPrevias() {
    if (this.tg && this.tg.previas) await this.tg.previas.limpar();
    this.log('Cache de carregamento limpo.');
    this._emit();
  }

  setMiniaturas(ligado) {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    else if (this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }

  setCacheSize(gb) {
    this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10));
    this.saveConfig(this.config);
    this._emit();
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Falha no backup do índice:', e.message)), 30000);
  }

  backupNow() {
    return this._serial(async () => {
      clearTimeout(this._backupTimer);
      this._backupTimer = null;
      if (!this.tg || !this.tg.peer || !this._masterKey) return;
      this._backingUp = true;
      try {
        const epoch = this._vaultEpoch;
        const key = this._masterKey;
        try {
          const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId, key);
          if (remoto && remoto.locked) {
            this.log('Backup abortado: o índice remoto está bloqueado e não pôde ser conferido.');
            return;
          }
          if (remoto && !remoto.igual) this._aplicarRemoto(remoto);
        } catch (e) {
          if (isDecryptError(e)) {
            this.log('Backup abortado: erro ao decifrar o índice remoto (chave incompatível):', e.message);
            return;
          }
          this.log('Não consegui conferir o índice do canal:', e.message);
        }
        if (epoch !== this._vaultEpoch || this._masterKey !== key || !this._masterKey) {
          this.log('Backup abortado: estado do cofre mudou durante a operação.');
          return;
        }
        const old = this.config.lastBackupMsgId;
        const json = this.index.toJSON();
        const id = await this.tg.backupIndex(json, path.join(this.dataDir, 'temp'), key);
        this.config.lastBackupMsgId = id;
        this.saveConfig(this.config);
        this._gravarBase(json);
        if (old && old !== id) await this.tg.deleteMessages([old]).catch(() => {});
        this.log('Índice salvo no Telegram (rev', this.index.rev + ').');
      } finally {
        this._backingUp = false;
      }
    });
  }

  async logout() {
    await this.shutdown();
    if (this.tg) { await this.tg.connect().catch(() => {}); await this.tg.logout(); await this.tg.disconnect(); }
    this._vaultEpoch++;
    if (this._masterKey) { this._masterKey.fill(0); this._masterKey = null; }
    if (this._pendingRememberedKey) { this._pendingRememberedKey.fill(0); this._pendingRememberedKey = null; }
    this._remoteLockedIndex = null;
    this.config.session = '';
    this.config.channel = null;
    this.config.lastBackupMsgId = null;
    delete this.config.masterKey;
    delete this.config.vault;
    this.saveConfig(this.config);
    try { fs.rmSync(path.join(this.dataDir, brand.localIndexFileName), { force: true }); } catch {}
    try { fs.rmSync(this._arqBase(), { force: true }); } catch {}
    this.index._reset();
    this.user = null; this.status = 'desconectado';
    this._emit();
  }

  async shutdown() {
    this._pararTimers();
    this.miniaturas.parar();
    await this.mounter.unmount().catch(() => {});
    if (this.index.rev && this._backupTimer) { clearTimeout(this._backupTimer); this._backupTimer = null; await this.backupNow().catch(() => {}); }
    try { this.index.saveNow(); } catch {}
    if (this.server) { await this.server.close(); this.server = null; }
    if (this.status === 'montado') this.status = 'conectado';
    this._vaultEpoch++;
    if (this._masterKey) { this._masterKey.fill(0); this._masterKey = null; }
    if (this._pendingRememberedKey) { this._pendingRememberedKey.fill(0); this._pendingRememberedKey = null; }
    delete this.config.masterKey;
  }
}

module.exports = { Engine, normalizaTelefone };
