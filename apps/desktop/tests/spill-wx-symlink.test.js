'use strict';
// P1-2 red + P2 temp-files: spill .part com 'wx' não segue symlink plantado
// (alvo intacto); cleanup de órfãos via lstat não remove através de symlink.
// TEMP only (mkdtemp), nenhum caminho real tocado.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanupTempFiles, removeOrphanPart } = require('../src/webdav/temp-files');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tv-p12-'));
}

function tryWxSpill(filePath) {
  return new Promise((resolve) => {
    const stream = fs.createWriteStream(filePath, { flags: 'wx' });
    stream.on('open', () => { stream.end('EXPLOIT'); });
    stream.on('finish', () => resolve({ ok: true }));
    stream.on('error', (e) => resolve({ ok: false, code: e.code }));
  });
}

test('P1-2: createWriteStream wx recusa symlink plantado e nao trunca o alvo', async () => {
  const dir = tmp();
  try {
    const target = path.join(dir, 'vítima.txt');
    fs.writeFileSync(target, 'ORIGINAL');
    const linkPath = path.join(dir, 'abc123.0.part');
    fs.symlinkSync(target, linkPath, 'file');
    const res = await tryWxSpill(linkPath);
    assert.equal(res.ok, false, "wx deve falhar (EEXIST) com symlink existente");
    assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL', 'alvo nao pode ser truncado');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: createWriteStream wx aceita path novo e grava normalmente', async () => {
  const dir = tmp();
  try {
    const filePath = path.join(dir, 'abc123.0.part');
    const res = await tryWxSpill(filePath);
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'EXPLOIT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: cleanup de orfaos nao remove atraves de symlink .part plantado', () => {
  const dir = tmp();
  try {
    const target = path.join(dir, 'vítima.txt');
    fs.writeFileSync(target, 'ORIGINAL');
    const linkPath = path.join(dir, 'planted.0.part');
    fs.symlinkSync(target, linkPath, 'file');
    const logs = [];
    const res = cleanupTempFiles(dir, new Set(), (...a) => logs.push(a.join(' ')));
    assert.equal(res.arquivos, 0, 'symlink nao conta como orfao removido');
    assert.equal(fs.readFileSync(target, 'utf8'), 'ORIGINAL', 'alvo nao pode sumir pelo cleanup');
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'o proprio symlink tambem fica (fail-closed, boot seguinte tenta de novo)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2: removeOrphanPart remove .part regular fora de inUse e preserva os demais', () => {
  const dir = tmp();
  try {
    const orphan = path.join(dir, 'orfao.1.part');
    const inUse = path.join(dir, 'ativo.0.part');
    fs.writeFileSync(orphan, 'lixo');
    fs.writeFileSync(inUse, 'dados');
    const logs = [];
    const used = new Set([inUse]);
    const res = cleanupTempFiles(dir, used, (...a) => logs.push(a.join(' ')));
    assert.equal(res.arquivos, 1);
    assert.equal(fs.existsSync(orphan), false);
    assert.equal(fs.readFileSync(inUse, 'utf8'), 'dados');
    assert.equal(removeOrphanPart(dir, used, 'nao-e-part.txt'), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
