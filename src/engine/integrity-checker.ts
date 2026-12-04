'use strict';
// Local index and optional remote Telegram message integrity verifier.
const cryptoMod = require('../crypto');

function isEncryptedNode(node, parts) {
  return Boolean(node.wrappedKey || node.fileId || parts.some((pt) => pt && pt.encSize !== undefined));
}

function validateEncryptedMetadata(node, masterKey, errors) {
  if (node.size <= 0) return;
  if (!node.fileId || !node.wrappedKey) {
    errors.push({ path: node.path, reason: 'Metadados criptográficos (fileId/wrappedKey) ausentes.' });
    return;
  }
  if (!masterKey) return;
  try {
    const fk = cryptoMod.unwrapFileKey(masterKey, node.wrappedKey, node.fileId);
    fk.fill(0);
  } catch (e) {
    errors.push({ path: node.path, reason: `Falha ao decifrar chave do arquivo: ${e.message}` });
  }
}

function validatePart(node, part, errors, remoteGroups, checkRemote) {
  if (!part || !Number.isInteger(part.msgId)) {
    errors.push({ path: node.path, reason: 'Parte com msgId inválido.' });
    return;
  }
  if (part.encSize !== undefined && part.size !== undefined) {
    validatePartEncryptedSize(node, part, errors);
  }
  if (!checkRemote) return;
  const groupKey = JSON.stringify(part.chat || null);
  if (!remoteGroups.has(groupKey)) remoteGroups.set(groupKey, { ref: part.chat || null, items: [] });
  remoteGroups.get(groupKey).items.push({ path: node.path, msgId: part.msgId });
}

function validatePartEncryptedSize(node, part, errors) {
  try {
    const expected = cryptoMod.encryptedSizeForPlain(part.size);
    if (part.encSize !== expected) {
      errors.push({
        path: node.path,
        msgId: part.msgId,
        reason: `Tamanho cifrado inconsistente (esperado ${expected}, atual ${part.encSize}).`,
      });
    }
  } catch (e) {
    errors.push({ path: node.path, msgId: part.msgId, reason: e.message });
  }
}

async function checkRemoteBatches(tg, remoteGroups, errors) {
  for (const { ref, items } of remoteGroups.values()) {
    for (let i = 0; i < items.length; i += 100) {
      const batch = items.slice(i, i + 100);
      const exists = await tg.mensagensExistem(ref, batch.map((x) => x.msgId));
      batch.forEach((item, idx) => {
        if (!exists[idx]) {
          errors.push({ path: item.path, msgId: item.msgId, reason: `Mensagem ${item.msgId} ausente no Telegram.` });
        }
      });
    }
  }
}

class IntegrityChecker {
  async verify({ verificarRemoto = false, index, masterKey, tg, log, audit, onIntegrityEvent }) {
    const errors = [];
    const stats = { checkedFiles: 0, encryptedFiles: 0, plainFiles: 0, checkedParts: 0 };
    const remoteGroups = new Map();

    for (const node of index.nodes.values()) {
      if (node.type !== 'file') continue;
      this._inspectFileNode(node, masterKey, verificarRemoto, stats, errors, remoteGroups);
    }

    let remoteChecked = false;
    if (verificarRemoto && tg?.peer && typeof tg.mensagensExistem === 'function') {
      remoteChecked = true;
      await checkRemoteBatches(tg, remoteGroups, errors);
    }

    const result = {
      ok: errors.length === 0,
      ...stats,
      remoteChecked,
      errors,
      checkedAt: Date.now(),
    };
    this._recordResult(result, { log, audit, onIntegrityEvent });
    return result;
  }

  _inspectFileNode(node, masterKey, checkRemote, stats, errors, remoteGroups) {
    stats.checkedFiles++;
    const parts = Array.isArray(node.parts) ? node.parts : [];
    const encrypted = isEncryptedNode(node, parts);
    if (encrypted) {
      stats.encryptedFiles++;
      validateEncryptedMetadata(node, masterKey, errors);
    }
    if (!encrypted) stats.plainFiles++;
    for (const pt of parts) {
      stats.checkedParts++;
      validatePart(node, pt, errors, remoteGroups, checkRemote);
    }
  }

  _recordResult(result, { log, audit, onIntegrityEvent }) {
    const { ok, checkedFiles, checkedParts, errors, remoteChecked } = result;
    const auditMsg = ok
      ? `Integridade verificada (${checkedFiles} arquivo(s), ${checkedParts} parte(s))`
      : `Falha na verificação de integridade (${errors.length} erro(s))`;
    audit(ok ? 'INTEGRITY_OK' : 'INTEGRITY_FAIL', auditMsg, {
      checkedFiles,
      checkedParts,
      errorCount: errors.length,
      remoteChecked,
    });
    log(ok
      ? `Verificação de integridade concluída: ${checkedFiles} arquivo(s), ${checkedParts} parte(s) OK.`
      : `Verificação de integridade encontrou ${errors.length} inconsistência(s).`);
    if (onIntegrityEvent) onIntegrityEvent(result);
  }
}

module.exports = { IntegrityChecker };
