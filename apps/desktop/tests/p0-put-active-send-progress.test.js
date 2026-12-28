'use strict';
// Regression: a large encrypted PUT can spend minutes sending its Telegram
// sub-parts. The bridge must receive real send-progress frames between the
// initial phase-1 ACK and the final persisted-part ACK.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('PUT: progresso real do envio Telegram renova o idle antes do checkpoint final', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tv-active-send-'));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });

  const index = new IndexStore(path.join(dir, 'index.json'));
  index.load();
  let nextMsgId = 1;
  const storage = {
    async uploadFile(localPath, _name, _caption, onProgress) {
      // Simula uma mensagem grande dividida em várias partes MTProto:
      // cada callback representa uma parte efetivamente enviada ao Telegram.
      for (const fraction of [0.2, 0.4, 0.6, 0.8, 1]) {
        await sleep(80);
        onProgress?.(fraction, 'bot-teste');
      }
      const data = await fsp.readFile(localPath);
      return { msgId: nextMsgId++, size: data.length };
    },
    async deleteMessages() {},
  };

  const server = new DriveServer({
    index,
    storage,
    tmpDir: path.join(dir, 'tmp'),
    token: 'token-teste',
    getMasterKey: () => Buffer.alloc(32, 0x44),
    getVaultEpoch: () => 1,
    getPartSizeMib: () => 1,
  });
  const port = await server.start(0);
  t.after(async () => { await server.close(); });

  const root = path.join(dir, 'root');
  await fsp.mkdir(root);
  const file = path.join(root, 'arquivo-grande.bin');
  await fsp.writeFile(file, crypto.randomBytes(256 * 1024));

  const bridgeLogs = [];
  const bridge = new CfApiRemoteBridge({
    syncRootPath: root,
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'token-teste',
    send: async () => ({ ok: true }),
    log: (...args) => bridgeLogs.push(args.join(' ')),
    // Folga generosa contra jitter de timer no Windows (~15.6ms) e carga da
    // suite: frames a cada 80ms renovam o idle de 800ms com margem de 10x.
    idleTimeoutMs: 800,
    backstopMs: 8000,
  });

  const result = await bridge.uploadFile(file);
  assert.ok(result.fileId);
  assert.equal(bridgeLogs.some((line) => /idle-timeout/.test(line)), false,
    'progresso Telegram deve impedir falso idle durante o envio ativo');
});
