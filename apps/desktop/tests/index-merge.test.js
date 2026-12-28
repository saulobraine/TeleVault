'use strict';
// Pure-logic tests for the 3-way index merge (base, local, remote).
// No disk, network, Electron or sidecar access.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeIndex, validateIndexTree } = require('../src/index-store/merge');
const { indexDocumentFingerprint } = require('../src/index-store/version');

function fileNode(path, overrides = {}) {
  return {
    path,
    type: 'file',
    size: 10,
    mtime: 100,
    fileId: 'file-1',
    parts: [{ msgId: 1, size: 10 }],
    ...overrides,
  };
}

function dirNode(path) {
  return { path, type: 'dir', mtime: 100, ctime: 100 };
}

function doc(nodes, overrides = {}) {
  return { rev: 1, nodes, meta: {}, ...overrides };
}

function pathsOf(merged) {
  return merged.nodes.map((node) => node.path);
}

function readyDocument(outcome) {
  assert.equal(outcome.status, 'ready');
  return outcome.document;
}

function blockedOutcome(outcome) {
  assert.equal(outcome.status, 'blocked');
  assert.equal('document' in outcome, false);
  return outcome;
}

test('mergeIndex bloqueia paths duplicados apos normalizacao', () => {
  const invalid = doc([fileNode('/Docs/a.txt'), fileNode('/docs/a.txt', { fileId: 'file-2' })]);
  const outcome = blockedOutcome(mergeIndex(doc([]), invalid, doc([])));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'duplicate-path'));
});

test('mergeIndex bloqueia fileId duplicado em paths diferentes', () => {
  const invalid = doc([fileNode('/a.txt'), fileNode('/b.txt')]);
  const outcome = blockedOutcome(mergeIndex(doc([]), invalid, doc([])));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'duplicate-file-id'));
});

test('mergeIndex bloqueia filho cujo pai materializado e arquivo', () => {
  const invalid = doc([fileNode('/a'), fileNode('/a/b.txt', { fileId: 'file-2' })]);
  const outcome = blockedOutcome(mergeIndex(doc([]), invalid, doc([])));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'file-parent'));
});

test('mergeIndex bloqueia paths nao canonicos e traversal', () => {
  const invalid = doc([fileNode('/safe/../escape.txt')]);
  const outcome = blockedOutcome(mergeIndex(doc([]), invalid, doc([])));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'invalid-path'));
});

test('validateIndexTree rejeita path vazio, relativo, raiz de arquivo e segmentos nao canonicos', () => {
  const invalidPaths = ['', 'relative.txt', '/', '/a//b.txt', '/a/'];
  for (const invalidPath of invalidPaths) {
    const node = fileNode(invalidPath);
    assert.ok(validateIndexTree(doc([node])).some((issue) => issue.reason === 'invalid-path'));
  }
});

test('mergeIndex aceita diretórios pais implicitos e raiz sintetica', () => {
  const valid = doc([dirNode('/'), fileNode('/a/b.txt')]);
  const outcome = mergeIndex(doc([]), valid, valid);
  assert.equal(outcome.status, 'ready');
  assert.deepEqual(pathsOf(outcome.document), ['/a/b.txt']);
});

test('mergeIndex identifica qual snapshot contem a arvore invalida', () => {
  const valid = doc([]);
  const invalid = doc([fileNode('/safe/../escape.txt')]);
  for (const [treeSource, base, local, remote] of [
    ['base', invalid, valid, valid],
    ['local', valid, invalid, valid],
    ['remote', valid, valid, invalid],
  ]) {
    const outcome = blockedOutcome(mergeIndex(base, local, remote));
    assert.ok(outcome.conflicts.some((conflict) =>
      conflict.type === 'invalid-tree'
      && conflict.treeSource === treeSource
      && !('source' in conflict)));
  }
});

test('validateIndexTree e pura e reporta todos os problemas estruturais', () => {
  const invalid = doc([fileNode('/a'), fileNode('/a/b.txt', { fileId: 'file-2' }), fileNode('/c.txt', { fileId: 'file-1' })]);
  const before = JSON.stringify(invalid);
  const issues = validateIndexTree(invalid);
  assert.ok(issues.some((issue) => issue.reason === 'file-parent'));
  assert.ok(issues.some((issue) => issue.reason === 'duplicate-file-id'));
  assert.equal(JSON.stringify(invalid), before);
});

test('mergeIndex sem mudanças dos dois lados mantém o índice e não gera conflito', () => {
  const base = doc([dirNode('/docs'), fileNode('/docs/a.txt')]);
  const local = doc([dirNode('/docs'), fileNode('/docs/a.txt')]);
  const remote = doc([dirNode('/docs'), fileNode('/docs/a.txt')]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.deepEqual(pathsOf(merged), ['/docs', '/docs/a.txt']);
  assert.equal(merged.rev, 1);
});

test('mergeIndex só local mudou: versão local entra sem conflito', () => {
  const base = doc([fileNode('/a.txt')]);
  const local = doc([fileNode('/a.txt', { size: 20, mtime: 200, parts: [{ msgId: 2, size: 20 }] })]);
  const remote = doc([fileNode('/a.txt')]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.equal(merged.nodes[0].size, 20);
  assert.equal(merged.rev, 2);
});

test('mergeIndex só remote mudou: versão remota entra sem conflito', () => {
  const base = doc([fileNode('/a.txt')]);
  const local = doc([fileNode('/a.txt')]);
  const remote = doc([fileNode('/a.txt', { size: 30, mtime: 300, parts: [{ msgId: 3, size: 30 }] })]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.equal(merged.nodes[0].size, 30);
});

test('mergeIndex modify-modify bloqueia a união e nunca escolhe um lado em silêncio', () => {
  const base = doc([fileNode('/a.txt')]);
  const local = doc([fileNode('/a.txt', { size: 20, mtime: 200, parts: [{ msgId: 2, size: 20 }] })]);
  const remote = doc([fileNode('/a.txt', { size: 30, mtime: 300, parts: [{ msgId: 3, size: 30 }] })]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.deepEqual(outcome.metaConflicts, []);
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].path, '/a.txt');
  assert.equal(outcome.conflicts[0].type, 'modify-modify');
  assert.equal(outcome.conflicts[0].resolution, 'blocked');
  assert.equal(outcome.conflicts[0].local.size, 20);
  assert.equal(outcome.conflicts[0].remote.size, 30);
});

test('mergeIndex create-create divergente bloqueia a união', () => {
  const base = doc([]);
  const local = doc([fileNode('/novo.txt', { size: 20, parts: [{ msgId: 2, size: 20 }] })]);
  const remote = doc([fileNode('/novo.txt', { size: 30, parts: [{ msgId: 3, size: 30 }] })]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].type, 'create-create');
  assert.equal(outcome.conflicts[0].resolution, 'blocked');
});

test('mergeIndex create-create idêntico entra sem conflito', () => {
  const base = doc([]);
  const local = doc([fileNode('/novo.txt')]);
  const remote = doc([fileNode('/novo.txt')]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.deepEqual(pathsOf(merged), ['/novo.txt']);
});

test('mergeIndex delete vs intacto apaga sem conflito; delete vs modify bloqueia a união', () => {
  const base = doc([fileNode('/a.txt'), fileNode('/b.txt', { fileId: 'file-2' })]);
  const local = doc([]);
  const remote = doc([fileNode('/a.txt'), fileNode('/b.txt', { fileId: 'file-2', size: 99, mtime: 999, parts: [{ msgId: 9, size: 99 }] })]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].path, '/b.txt');
  assert.equal(outcome.conflicts[0].type, 'delete-modify');
  assert.equal(outcome.conflicts[0].resolution, 'blocked');
  assert.equal(outcome.conflicts[0].local, null);
  assert.equal(outcome.conflicts[0].remote.size, 99);
});

test('mergeIndex rename de um lado só move o arquivo sem conflito', () => {
  const base = doc([fileNode('/antes.txt')]);
  const local = doc([fileNode('/depois.txt')]);
  const remote = doc([fileNode('/antes.txt')]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.deepEqual(pathsOf(merged), ['/depois.txt']);
});

test('mergeIndex rename para destino criado por outro arquivo no outro lado bloqueia a união', () => {
  const base = doc([fileNode('/origem.txt'), fileNode('/outro.txt', { fileId: 'file-2' })]);
  const local = doc([fileNode('/destino.txt', { fileId: 'file-1' }), fileNode('/outro.txt', { fileId: 'file-2' })]);
  const remote = doc([
    fileNode('/origem.txt'),
    fileNode('/outro.txt', { fileId: 'file-2' }),
    fileNode('/destino.txt', { fileId: 'file-3', parts: [{ msgId: 3, size: 10 }] }),
  ]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].type, 'rename-collision');
  assert.equal(outcome.conflicts[0].source, '/origem.txt');
  assert.equal(outcome.conflicts[0].resolution, 'blocked');
  assert.equal(outcome.conflicts[0].local.fileId, 'file-1');
  assert.equal(outcome.conflicts[0].remote.fileId, 'file-3');
});

test('mergeIndex move contra edição na origem bloqueia a união e carrega as duas versões', () => {
  const base = doc([fileNode('/origem.txt')]);
  const local = doc([fileNode('/movido.txt')]);
  const remote = doc([fileNode('/origem.txt', { size: 55, mtime: 500, parts: [{ msgId: 5, size: 55 }] })]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].type, 'move-modify');
  assert.equal(outcome.conflicts[0].source, '/origem.txt');
  assert.equal(outcome.conflicts[0].resolution, 'blocked');
  assert.equal(outcome.conflicts[0].local.path, '/movido.txt');
  assert.equal(outcome.conflicts[0].remote.path, '/origem.txt');
  assert.equal(outcome.conflicts[0].remote.size, 55);
});

test('mergeIndex mesmo arquivo movido para dois destinos bloqueia a união', () => {
  const base = doc([fileNode('/origem.txt')]);
  const local = doc([fileNode('/local.txt')]);
  const remote = doc([fileNode('/remoto.txt')]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(outcome.conflicts.length, 1);
  assert.equal(outcome.conflicts[0].type, 'move-move');
  assert.equal(outcome.conflicts[0].source, '/origem.txt');
  assert.equal(outcome.conflicts[0].resolution, 'blocked');
});

test('mergeIndex é puro: não muta as entradas e é determinístico', () => {
  const base = doc([fileNode('/a.txt')]);
  const local = doc([fileNode('/a.txt', { size: 20, parts: [{ msgId: 2, size: 20 }] })]);
  const remote = doc([fileNode('/a.txt', { size: 30, parts: [{ msgId: 3, size: 30 }] })]);
  const before = JSON.stringify({ base, local, remote });
  const first = mergeIndex(base, local, remote);
  const second = mergeIndex(base, local, remote);
  assert.equal(JSON.stringify({ base, local, remote }), before);
  assert.deepEqual(first, second);
  first.conflicts[0].local.size = 777;
  assert.equal(local.nodes[0].size, 20);
});

function vaultMeta(salt, updatedAt) {
  return {
    v: 1,
    salt,
    scryptParams: { N: 32768, r: 8, p: 1 },
    keyCheck: { v: 1, iv: 'iv', tag: 'tag', ct: 'ct' },
    updatedAt,
  };
}

test('mergeIndex meta remota nova (vault) entra quando local não tocou na meta', () => {
  const base = doc([fileNode('/a.txt')], { meta: { vault: vaultMeta('sal-base', 100) } });
  const local = doc([fileNode('/a.txt')], { meta: { vault: vaultMeta('sal-base', 100) } });
  const remote = doc([fileNode('/a.txt')], { meta: { vault: vaultMeta('sal-remota', 200) } });
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.equal(merged.meta.vault.salt, 'sal-remota');
  assert.equal(merged.rev, 1);
});

test('mergeIndex remoção remota do vault propaga quando local não tocou na meta', () => {
  const base = doc([], { meta: { vault: vaultMeta('sal-base', 100) } });
  const local = doc([], { meta: { vault: vaultMeta('sal-base', 100) } });
  const remote = doc([], { meta: {} });
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.equal(merged.meta.vault, undefined);
});

test('mergeIndex vault alterado dos dois lados bloqueia a união via metaConflito', () => {
  const base = doc([], { meta: { vault: vaultMeta('sal-base', 100) } });
  const local = doc([], { meta: { vault: vaultMeta('sal-local', 300) } });
  const remote = doc([], { meta: { vault: vaultMeta('sal-remota', 200) } });
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.deepEqual(outcome.conflicts, []);
  assert.equal(outcome.metaConflicts.length, 1);
  assert.equal(outcome.metaConflicts[0].path, '/meta/vault');
  assert.equal(outcome.metaConflicts[0].resolution, 'blocked');
  assert.equal(outcome.metaConflicts[0].localPresent, true);
  assert.equal(outcome.metaConflicts[0].remotePresent, true);
  assert.equal('local' in outcome.metaConflicts[0], false);
  assert.equal('remote' in outcome.metaConflicts[0], false);
  assert.equal(JSON.stringify(outcome.metaConflicts).includes('sal-local'), false);
  assert.equal(JSON.stringify(outcome.metaConflicts).includes('sal-remota'), false);
});

test('mergeIndex sync.chats une entradas dos dois lados e mantém o maior lastId', () => {
  const base = doc([], { meta: { sync: { chats: { c1: { at: 1, lastId: 5, title: 'Base' } } } } });
  const local = doc([], { meta: { sync: { chats: {
    c1: { at: 10, lastId: 7, title: 'Local' },
    c2: { at: 10, lastId: 3, title: 'SoLocal' },
  } } } });
  const remote = doc([], { meta: { sync: { chats: {
    c1: { at: 20, lastId: 9, title: 'Remota' },
    c3: { at: 20, lastId: 4, title: 'SoRemota' },
  } } } });
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.deepEqual(Object.keys(merged.meta.sync.chats).sort(), ['c1', 'c2', 'c3']);
  assert.equal(merged.meta.sync.chats.c1.lastId, 9);
  assert.equal(merged.meta.sync.chats.c1.title, 'Remota');
  merged.meta.sync.chats.c1.title = 'Mutado';
  assert.equal(remote.meta.sync.chats.c1.title, 'Remota');
});

test('mergeIndex pastas une canais dos dois lados por ref.id', () => {
  const entrada = (path, id) => ({ path, title: path, ref: { type: 'channel', id }, lastId: 1, at: 100 });
  const base = doc([], { meta: { pastas: {} } });
  const local = doc([], { meta: { pastas: { '/docs': entrada('/docs', 111) } } });
  const remote = doc([], { meta: { pastas: { '/fotos': entrada('/fotos', 222) } } });
  const merged = readyDocument(mergeIndex(base, local, remote));
  const caminhos = Object.values(merged.meta.pastas).map((entry) => entry.path).sort();
  assert.deepEqual(caminhos, ['/docs', '/fotos']);
});

test('mergeIndex chave desconhecida da meta divergente bloqueia; de um lado só propaga', () => {
  const base = doc([], { meta: { custom: 1 } });
  const local = doc([], { meta: { custom: 2 } });
  const remote = doc([], { meta: { custom: 3 } });
  const divergente = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(divergente.metaConflicts.length, 1);
  assert.equal(divergente.metaConflicts[0].path, '/meta/custom');
  assert.equal(divergente.metaConflicts[0].resolution, 'blocked');
  const umLado = readyDocument(mergeIndex(base, local, doc([], { meta: { custom: 1 } })));
  assert.equal(umLado.meta.custom, 2);
});

test('mergeIndex meta igual ao remoto em qualquer ordem de chaves não bumpa rev', () => {
  const base = doc([fileNode('/a.txt')], { meta: { um: 1, dois: 2 } });
  const local = doc([fileNode('/a.txt')], { meta: { dois: 2, um: 1 } });
  const remote = doc([fileNode('/a.txt')], { meta: { um: 1, dois: 2 } });
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.equal(merged.rev, 1);
});


test('fingerprint ignora timestamps da raiz sintética reconstruída pelo IndexStore', () => {
  const withoutRoot = doc([fileNode('/a.txt')]);
  const withRootA = doc([dirNode('/'), fileNode('/a.txt')]);
  const withRootB = doc([{ ...dirNode('/'), mtime: 999, ctime: 1000 }, fileNode('/a.txt')]);
  assert.equal(indexDocumentFingerprint(withRootA), indexDocumentFingerprint(withRootB));
  assert.equal(indexDocumentFingerprint(withoutRoot), indexDocumentFingerprint(withRootA));
});

test('fingerprint de documento ignora savedAt e ordenação de objetos/nodes, mas detecta conteúdo', () => {
  const first = {
    rev: 7,
    savedAt: 100,
    meta: { sync: { b: 2, a: 1 }, vault: { salt: 'opaque' } },
    nodes: [fileNode('/b.txt'), fileNode('/a.txt')],
  };
  const reordered = {
    nodes: [fileNode('/a.txt'), fileNode('/b.txt')],
    meta: { vault: { salt: 'opaque' }, sync: { a: 1, b: 2 } },
    savedAt: 999,
    rev: 7,
  };
  assert.equal(indexDocumentFingerprint(first), indexDocumentFingerprint(reordered));
  assert.notEqual(indexDocumentFingerprint(first), indexDocumentFingerprint({ ...reordered, rev: 8 }));
  assert.notEqual(indexDocumentFingerprint(first), indexDocumentFingerprint({ ...reordered, version: 2 }));
  assert.notEqual(indexDocumentFingerprint(first), indexDocumentFingerprint({
    ...reordered,
    nodes: [fileNode('/a.txt'), fileNode('/b.txt', { size: 11 })],
  }));
});

test('mergeIndex bloqueia documentos com paths duplicados após normalização', () => {
  const base = doc([]);
  const local = doc([
    fileNode('/Docs/report.txt', { fileId: 'file-a' }),
    fileNode('/docs\\\\report.txt', { fileId: 'file-b' }),
  ]);
  const remote = doc([]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'duplicate-path'));
});

test('mergeIndex bloqueia fileId duplicado em caminhos distintos', () => {
  const base = doc([]);
  const local = doc([
    fileNode('/a.txt', { fileId: 'same-id' }),
    fileNode('/b.txt', { fileId: 'same-id' }),
  ]);
  const remote = doc([]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'duplicate-file-id'));
});

test('mergeIndex bloqueia arquivo usado como pai de outro nó', () => {
  const base = doc([]);
  const local = doc([
    fileNode('/folder', { fileId: 'parent-file' }),
    fileNode('/folder/child.txt', { fileId: 'child-file' }),
  ]);
  const remote = doc([]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.ok(outcome.conflicts.some((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'file-parent'));
});

test('mergeIndex aceita diretórios implícitos quando não há pai materializado', () => {
  const base = doc([]);
  const local = doc([fileNode('/implicit/child.txt')]);
  const remote = doc([]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.deepEqual(pathsOf(merged), ['/implicit/child.txt']);
});

test('mergeIndex bloqueia nós malformados sem lançar exceção', () => {
  const base = doc([]);
  const local = doc([null, { path: 42, type: 'file' }]);
  const remote = doc([]);
  const outcome = blockedOutcome(mergeIndex(base, local, remote));
  assert.equal(outcome.conflicts.length, 2);
  assert.ok(outcome.conflicts.every((conflict) => conflict.type === 'invalid-tree' && conflict.reason === 'invalid-path'));
});

test('mergeIndex aceita raiz sintética de diretório', () => {
  const base = doc([dirNode('/')]);
  const local = doc([dirNode('/'), fileNode('/a.txt')]);
  const remote = doc([dirNode('/')]);
  const merged = readyDocument(mergeIndex(base, local, remote));
  assert.deepEqual(pathsOf(merged), ['/a.txt']);
});
