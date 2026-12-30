'use strict';

// Regressão: em todo boot o log dizia
//   "Placeholders: 14303 criado(s), 848 convertido(s) de arquivo solto, 0 já em nuvem"
// porque createPlaceholdersFromIndex classificava por EXISTÊNCIA em disco
// (fs.promises.access) e nunca perguntava ao sidecar se o arquivo já era um
// placeholder CFAPI. O classificador puro (classifyDiskPlaceholder) existia e
// estava testado, mas não era chamado no caminho de produção: todo arquivo com
// entrada em disco virava "convertido de arquivo solto" e "já em nuvem" ficava 0.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CfApiManager } = require('../src/cfapi');

function node(relPath) {
  return {
    path: `/${relPath}`,
    type: 'file',
    size: 1024,
    mtime: 1_700_000_000_000,
    ctime: 1_700_000_000_000,
    fileId: `fid-${relPath}`,
    parts: [{ msgId: 1, size: 1024, encSize: 1080 }],
  };
}

function makeTempRoot(files) {
  const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'televault-boot-'));
  for (const relPath of files) fs.writeFileSync(path.join(rootPath, relPath), 'x');
  return rootPath;
}

function makeManager(rootPath, fileNames, placeholderState) {
  const manager = Object.create(CfApiManager.prototype);
  const logs = [];
  const replies = [];
  manager.config = {
    syncRootPath: rootPath,
    log: (...args) => logs.push(args.join(' ')),
    indexStore: { list: (dir) => (dir === '/' ? fileNames.map(node) : []) },
    driveServer: { port: 0, token: '' },
  };
  manager._fetchPlaceholdersInflight = new Map();
  manager._fetchPlaceholdersCache = new Map();
  manager.sendCommand = async (cmd) => {
    replies.push(cmd);
    if (cmd.action === 'getPlaceholderInfo') return placeholderState(cmd.path);
    return { converted: true };
  };
  return { manager, logs, replies };
}

const acts = (replies, action) => replies.filter((reply) => reply.action === action);

test('boot conta placeholder existente como já em nuvem e não reconverte', async () => {
  const rootPath = makeTempRoot(['nuvem.bin', 'solto.bin']);
  const { manager, logs, replies } = makeManager(rootPath, ['nuvem.bin', 'solto.bin'], (relPath) => ({
    exists: true,
    isDir: false,
    isPlaceholder: relPath === 'nuvem.bin',
  }));

  await manager.createPlaceholdersFromIndex();

  assert.deepEqual(
    acts(replies, 'convertFileToPlaceholder').map((reply) => reply.path),
    ['solto.bin'],
    'só o arquivo solto pode ser convertido; o placeholder já em nuvem não',
  );
  assert.match(logs.join('\n'), /0 criado\(s\), 1 convertido\(s\) de arquivo solto, 1 já em nuvem/);
  fs.rmSync(rootPath, { recursive: true, force: true });
});

test('boot não conta como já em nuvem quando o sidecar diz que não é placeholder', async () => {
  const rootPath = makeTempRoot(['solto.bin']);
  const { manager, logs } = makeManager(rootPath, ['solto.bin'], () => ({
    exists: true,
    isDir: false,
    isPlaceholder: false,
  }));

  await manager.createPlaceholdersFromIndex();

  assert.match(logs.join('\n'), /0 criado\(s\), 1 convertido\(s\) de arquivo solto, 0 já em nuvem/);
  fs.rmSync(rootPath, { recursive: true, force: true });
});

test('boot respeita o alreadyPlaceholder que o sidecar devolve na conversão', async () => {
  const rootPath = makeTempRoot(['solto.bin']);
  const manager = Object.create(CfApiManager.prototype);
  const logs = [];
  manager.config = {
    syncRootPath: rootPath,
    log: (...args) => logs.push(args.join(' ')),
    indexStore: { list: (dir) => (dir === '/' ? ['solto.bin'].map(node) : []) },
    driveServer: { port: 0, token: '' },
  };
  manager._fetchPlaceholdersInflight = new Map();
  manager._fetchPlaceholdersCache = new Map();
  manager.sendCommand = async (cmd) => {
    if (cmd.action === 'getPlaceholderInfo') return { exists: true, isDir: false, isPlaceholder: false };
    return { converted: false, alreadyPlaceholder: true, path: 'solto.bin' };
  };

  await manager.createPlaceholdersFromIndex();

  assert.match(logs.join('\n'), /0 criado\(s\), 0 convertido\(s\) de arquivo solto, 1 já em nuvem/);
  fs.rmSync(rootPath, { recursive: true, force: true });
});

test('boot cai para conversão quando getPlaceholderInfo falha', async () => {
  const rootPath = makeTempRoot(['solto.bin']);
  const manager = Object.create(CfApiManager.prototype);
  const logs = [];
  const replies = [];
  manager.config = {
    syncRootPath: rootPath,
    log: (...args) => logs.push(args.join(' ')),
    indexStore: { list: (dir) => (dir === '/' ? ['solto.bin'].map(node) : []) },
    driveServer: { port: 0, token: '' },
  };
  manager._fetchPlaceholdersInflight = new Map();
  manager._fetchPlaceholdersCache = new Map();
  manager.sendCommand = async (cmd) => {
    replies.push(cmd);
    if (cmd.action === 'getPlaceholderInfo') throw new Error('Sidecar command timeout');
    return { converted: true };
  };

  await manager.createPlaceholdersFromIndex();

  assert.equal(acts(replies, 'convertFileToPlaceholder').length, 1);
  assert.match(logs.join('\n'), /1 convertido\(s\) de arquivo solto, 0 já em nuvem/);
  fs.rmSync(rootPath, { recursive: true, force: true });
});
