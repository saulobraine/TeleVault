'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DriveServer } = require('../src/webdav');

// A limpeza de boot remove os *.part órfãos de uploads interrompidos
// e nunca toca na parte de um upload em andamento.
test('limparTemporarios remove *.part órfãos e preserva partes em uso', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tdc-tmp-'));
  const tmpDir = path.join(dir, 'temp');
  await mkdir(tmpDir);
  try {
    for (const n of ['aaa.0.part', 'bbb.1.part']) await writeFile(path.join(tmpDir, n), Buffer.alloc(10));
    await writeFile(path.join(tmpDir, 'mantido.part'), Buffer.alloc(5));
    await writeFile(path.join(tmpDir, 'outro.txt'), 'x');

    const logs = [];
    const drive = new DriveServer({ index: {}, storage: {}, tmpDir, log: (...a) => logs.push(a.join(' ')) });
    drive._tmpEmUso.add(path.join(tmpDir, 'mantido.part')); // simula PUT em andamento

    const r = drive.limparTemporarios();

    assert.deepEqual(r, { arquivos: 2, bytes: 20 });
    assert.ok(logs.some((l) => l.includes('2') && l.includes('20')), 'log deve registrar arquivos/bytes');
    assert.deepEqual((await readdir(tmpDir)).sort(), ['mantido.part', 'outro.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
