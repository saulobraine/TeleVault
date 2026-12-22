'use strict';
// Local index and optional remote Telegram message integrity verifier.
import * as cryptoMod from '../crypto';
import type { EncryptedEnvelope } from '../crypto';
import type { IndexStore, IndexNode, IndexPart, ChatRef } from '../index-store';
import type { TelegramStorage } from '../telegram';

function isEncryptedNode(node: IndexNode, parts: IndexPart[]): boolean {
  return Boolean(node.wrappedKey || node.fileId || parts.some((pt) => pt && pt.encSize !== undefined));
}

function validateEncryptedMetadata(node: IndexNode, masterKey: Buffer | null, errors: IntegrityError[]): void {
  if ((node.size ?? 0) <= 0) return;
  if (!node.fileId || !node.wrappedKey) {
    errors.push({ path: node.path, reason: 'Metadados criptográficos (fileId/wrappedKey) ausentes.' });
    return;
  }
  if (!masterKey) return;
  try {
    const fk = cryptoMod.unwrapFileKey(masterKey, node.wrappedKey as EncryptedEnvelope, node.fileId);
    fk.fill(0);
  } catch (e) {
    errors.push({ path: node.path, reason: `Falha ao decifrar chave do arquivo: ${(e as Error).message}` });
  }
}

function validatePart(node: IndexNode, part: IndexPart, errors: IntegrityError[], remoteGroups: Map<string, RemoteGroup>, checkRemote: boolean): void {
  if (!part || !Number.isInteger(part.msgId)) {
    errors.push({ path: node.path, reason: 'Parte com msgId inválido.' });
    return;
  }
  if (part.encSize !== undefined && part.size !== undefined) {
    validatePartEncryptedSize(node, part, errors);
  }
  if (!checkRemote) return;
  const groupKey = JSON.stringify(part.chat || null);
  if (!remoteGroups.has(groupKey)) remoteGroups.set(groupKey, { ref: part.chat ?? null, items: [] });
  remoteGroups.get(groupKey)!.items.push({ path: node.path, msgId: part.msgId });
}

function validatePartEncryptedSize(node: IndexNode, part: IndexPart, errors: IntegrityError[]): void {
  try {
    const expected = cryptoMod.encryptedSizeForPlain(part.size as number);
    if (part.encSize !== expected) {
      errors.push({
        path: node.path,
        msgId: part.msgId,
        reason: `Tamanho cifrado inconsistente (esperado ${expected}, atual ${part.encSize}).`,
      });
    }
  } catch (e) {
    errors.push({ path: node.path, msgId: part.msgId, reason: (e as Error).message });
  }
}

async function checkRemoteBatches(tg: TelegramStorage, remoteGroups: Map<string, RemoteGroup>, errors: IntegrityError[]): Promise<void> {
  for (const { ref, items } of remoteGroups.values()) {
    if (!ref) continue;
    for (let i = 0; i < items.length; i += 100) {
      const batch = items.slice(i, i + 100);
      const exists = await tg.messagesExist(ref, batch.map((x) => x.msgId));
      batch.forEach((item, idx) => {
        if (!exists[idx]) {
          errors.push({ path: item.path, msgId: item.msgId, reason: `Mensagem ${item.msgId} ausente no Telegram.` });
        }
      });
    }
  }
}

interface IntegrityError {
  path: string;
  msgId?: number;
  reason: string;
}

interface RemoteGroup {
  ref: ChatRef | null;
  items: { path: string; msgId: number }[];
}

export interface IntegrityResult {
  ok: boolean;
  checkedFiles: number;
  encryptedFiles: number;
  plainFiles: number;
  checkedParts: number;
  remoteChecked: boolean;
  errors: IntegrityError[];
  checkedAt: number;
  scopePath?: string;
}

export interface IntegrityCheckerDeps {
  index: IndexStore;
  masterKey: Buffer | null;
  tg: TelegramStorage | null;
  verificarRemoto: boolean;
  scopePath?: string;
  log: (...args: unknown[]) => void;
  audit: (type: string, detail: string, meta: Record<string, unknown>) => void;
  onIntegrityEvent?: (result: IntegrityResult) => void;
}

export class IntegrityChecker {
  async verify(deps: IntegrityCheckerDeps): Promise<IntegrityResult> {
    const { index, masterKey, tg, verificarRemoto, scopePath, log, audit, onIntegrityEvent } = deps;
    const normalizedScope = typeof scopePath === 'string'
      ? scopePath.replace(/\\/g, '/').replace(/\/+$/g, '')
      : undefined;
    const scopeIsFile = normalizedScope ? index.get(normalizedScope)?.type === 'file' : false;
    const errors: IntegrityError[] = [];
    const stats = { checkedFiles: 0, encryptedFiles: 0, plainFiles: 0, checkedParts: 0 };
    const remoteGroups = new Map<string, RemoteGroup>();

    for (const node of index.allNodes()) {
      if (node.type !== 'file') continue;
      if (normalizedScope && node.path !== normalizedScope && (scopeIsFile || !node.path.startsWith(`${normalizedScope}/`))) continue;
      this._inspectFileNode(node, masterKey, verificarRemoto, stats, errors, remoteGroups);
    }

    let remoteChecked = false;
    if (verificarRemoto && tg?.peer && typeof tg.messagesExist === 'function') {
      remoteChecked = true;
      await checkRemoteBatches(tg, remoteGroups, errors);
    }

    const result: IntegrityResult = {
      ok: errors.length === 0,
      ...stats,
      remoteChecked,
      errors,
      checkedAt: Date.now(),
      ...(normalizedScope ? { scopePath: normalizedScope } : {}),
    };
    this._recordResult(result, { log, audit, onIntegrityEvent });
    return result;
  }

  _inspectFileNode(
    node: IndexNode,
    masterKey: Buffer | null,
    checkRemote: boolean,
    stats: { checkedFiles: number; encryptedFiles: number; plainFiles: number; checkedParts: number },
    errors: IntegrityError[],
    remoteGroups: Map<string, RemoteGroup>,
  ): void {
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

  _recordResult(
    result: IntegrityResult,
    { log, audit, onIntegrityEvent }: { log: (...args: unknown[]) => void; audit: (type: string, detail: string, meta: Record<string, unknown>) => void; onIntegrityEvent?: (result: IntegrityResult) => void },
  ): void {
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