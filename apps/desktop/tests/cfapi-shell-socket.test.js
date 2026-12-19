'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { ShellSocketServer, defaultShellPipeName } = require('../src/cfapi/shell-socket-server');

function sendNdjson(pipeName, payload) {
  return new Promise((resolve, reject) => {
    const client = net.connect(pipeName, () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    let buf = '';
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      client.end();
      resolve(JSON.parse(buf.slice(0, idx)));
    });
    client.on('error', reject);
  });
}

test('defaultShellPipeName is deterministic per username', () => {
  const a = defaultShellPipeName('Admin');
  const b = defaultShellPipeName('admin');
  assert.equal(a, b);
  assert.match(a, /^\\\\\.\\pipe\\TeleVaultShellExt-[0-9a-f]{16}$/);
});

test('ShellSocketServer handles getState, locked, path traversal, getThumbnail, and invokeCommand', async () => {
  const pipeName = `\\\\.\\pipe\\TeleVaultShellExt-test-${process.pid}-${Date.now()}`;
  const invoked = [];
  const thumbnailRequests = [];
  const server = new ShellSocketServer({
    pipeName,
    syncRootPath: 'C:\\Users\\testuser\\TeleVault',
    getState: async (relPath) => ({ status: 'synced', inSync: true, message: `ok:${relPath}` }),
    getThumbnail: async (relPath, size) => {
      thumbnailRequests.push([relPath, size]);
      return { ok: true, mime: 'image/jpeg', dataBase64: Buffer.from(relPath).toString('base64') };
    },
    invokeCommand: async (command, relPath) => { invoked.push([command, relPath]); },
  });
  await server.start();

  try {
    const okState = await sendNdjson(pipeName, { id: '1', op: 'getState', path: 'C:\\Users\\testuser\\TeleVault\\docs\\a.txt' });
    assert.equal(okState.ok, true);
    assert.equal(okState.status, 'synced');

    const traversal = await sendNdjson(pipeName, { id: '2', op: 'getState', path: 'C:\\Windows\\System32\\cmd.exe' });
    assert.equal(traversal.ok, false);

    server.setVaultLocked(true);
    const locked = await sendNdjson(pipeName, { id: '3', op: 'getState', path: 'C:\\Users\\testuser\\TeleVault\\docs\\a.txt' });
    assert.equal(locked.ok, true);
    assert.equal(locked.status, 'locked');

    const thumb = await sendNdjson(pipeName, { id: '4', op: 'getThumbnail', path: 'C:\\Users\\testuser\\TeleVault\\img.jpg', size: 128 });
    assert.equal(thumb.ok, true);
    assert.equal(thumb.mime, 'image/jpeg');
    assert.deepEqual(thumbnailRequests, [['img.jpg', 128]]);

    const cmd = await sendNdjson(pipeName, { id: '5', op: 'invokeCommand', command: 'pin', path: 'C:\\Users\\testuser\\TeleVault\\docs\\a.txt' });
    assert.equal(cmd.ok, true);
    assert.deepEqual(invoked, [['pin', 'docs/a.txt']]);
  } finally {
    await server.stop();
  }
});

test('ShellSocketServer rejeita linha maior que o cap sem buffer infinito', async () => {
  const pipeName = `\\\\.\\pipe\\TeleVaultShellExt-cap-${process.pid}-${Date.now()}`;
  const server = new ShellSocketServer({
    pipeName,
    syncRootPath: 'C:\\Users\\testuser\\TeleVault',
    getState: async () => ({ status: 'synced', inSync: true }),
    getThumbnail: async () => ({ ok: false, reason: 'not-cached' }),
    invokeCommand: async () => {},
  });
  await server.start();
  try {
    const response = await new Promise((resolve) => {
      const client = net.connect(pipeName, () => {
        client.write('a'.repeat(80 * 1024));
      });
      let buf = '';
      const done = (value) => { client.destroy(); resolve(value); };
      const timer = setTimeout(() => done(null), 2500);
      client.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\n');
        if (idx !== -1) { clearTimeout(timer); done(JSON.parse(buf.slice(0, idx))); }
      });
      client.on('close', () => { clearTimeout(timer); done(buf ? JSON.parse(buf.split('\n')[0]) : null); });
      client.on('error', () => { clearTimeout(timer); done(buf ? JSON.parse(buf.split('\n')[0]) : null); });
    });
    assert.ok(response, 'oversized line must get a response, not silence');
    assert.equal(response.ok, false);
    assert.equal(response.reason, 'request-too-large');
    const alive = await sendNdjson(pipeName, { id: '9', op: 'getState', path: 'C:\\Users\\testuser\\TeleVault\\docs\\a.txt' });
    assert.equal(alive.ok, true, 'server stays alive after rejecting an oversized line');
  } finally {
    await server.stop();
  }
});


test('ShellSocketServer rejeita comando desconhecido sem encaminhar ao runtime', async () => {
  const pipeName = `\\\\.\\pipe\\TeleVaultShellExt-command-${process.pid}-${Date.now()}`;
  const invoked = [];
  const server = new ShellSocketServer({
    pipeName,
    syncRootPath: 'C:\\Users\\testuser\\TeleVault',
    getState: async () => ({ status: 'synced', inSync: true }),
    getThumbnail: async () => ({ ok: false, reason: 'not-cached' }),
    invokeCommand: async (command, relPath) => { invoked.push([command, relPath]); },
  });
  await server.start();
  try {
    const response = await sendNdjson(pipeName, {
      id: 'unknown-command',
      op: 'invokeCommand',
      command: 'delete-everything',
      path: 'C:\\Users\\testuser\\TeleVault\\docs\\a.txt',
    });
    assert.equal(response.ok, false);
    assert.equal(response.reason, 'unsupported-command');
    assert.deepEqual(invoked, []);
  } finally {
    await server.stop();
  }
});


test('ShellSocketServer converte falha do handler em resposta tipada sem derrubar a conexão', async () => {
  const pipeName = `\\\\.\\pipe\\TeleVaultShellExt-failure-${process.pid}-${Date.now()}`;
  const server = new ShellSocketServer({
    pipeName,
    syncRootPath: 'C:\\Users\\testuser\\TeleVault',
    getState: async () => ({ status: 'synced', inSync: true }),
    getThumbnail: async () => ({ ok: false, reason: 'not-cached' }),
    invokeCommand: async () => { throw new Error('private internal detail'); },
  });
  await server.start();
  try {
    const response = await sendNdjson(pipeName, {
      id: 'failed-command',
      op: 'invokeCommand',
      command: 'pin',
      path: 'C:\\Users\\testuser\\TeleVault\\docs\\a.txt',
    });
    assert.equal(response.ok, false);
    assert.equal(response.reason, 'command-failed');
    assert.equal(response.message, undefined, 'internal error details must not cross the pipe');
  } finally {
    await server.stop();
  }
});
