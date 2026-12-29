'use strict';
// Regressão: armIdle/armCap em src/cfapi/upload-bridge.ts tinham unref().
// Com transporte em memória (sem socket) nada mais segura o event loop, então
// ele drena antes do timer disparar e o node:test cancela a promise pendente
// (cancelledByParent). Contrato: o timer do caminho de erro mantém o loop vivo
// até o settle rejeitar nomeado — mesmo sem socket. Ver #151
// (tests/cli-hunt-vega-unref-settle.test.js), que fechou a mesma classe de bug.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const bridgePath = path.join(__dirname, '..', 'src', 'cfapi', 'upload-bridge');

function runChild(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { err += chunk.toString(); });
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

const childScript = `
  const { EventEmitter } = require('node:events');
  const { Readable, Writable } = require('node:stream');
  const { CfApiRemoteBridge } = require(${JSON.stringify(bridgePath)});

  class FakeRequest extends Writable {
    _write(_chunk, _encoding, callback) { callback(); }
  }

  class FakeResponse extends EventEmitter {
    constructor() {
      super();
      this.statusCode = 200;
      this.headers = {};
      this.destroyed = false;
    }
    destroy() {
      this.destroyed = true;
      this.emit('close');
      return this;
    }
    write(chunk) {
      this.emit('data', Buffer.from(chunk));
    }
  }

  function fakeTransport() {
    const state = { request: null, respond: null };
    const transport = () => {
      state.request = new FakeRequest();
      return state.request;
    };
    state.attach = transport;
    return { state, transport: (url, options, callback) => {
      state.respond = callback;
      return transport();
    } };
  }

  function fixedChunkStream(chunks) {
    const data = Buffer.alloc(8192, 0x61);
    let index = 0;
    return new Readable({
      read() {
        if (index >= chunks) return;
        index += 1;
        this.push(data);
      },
    });
  }

  async function scenario(label, bridgeOptions, stream) {
    const fake = fakeTransport();
    const bridge = new CfApiRemoteBridge(Object.assign({
      syncRootPath: 'C:/Sync',
      baseUrl: 'http://fake.invalid',
      token: 'tok',
      send: async () => ({ ok: true }),
      log: () => {},
      httpRequest: fake.transport,
    }, bridgeOptions));
    const pending = bridge._send('PUT', '/arquivo-fake.bin', {
      stream,
      headers: { 'Content-Length': '8192' },
      contentLength: 8192,
    });
    const response = new FakeResponse();
    fake.state.respond(response);
    response.write(': progress part:-1/0\\n');
    try {
      await pending;
      console.log(label + ':RESOLVED_UNEXPECTED');
    } catch (error) {
      console.log(label + ':REJECTED:' + error.message);
    }
  }

  (async () => {
    await scenario('IDLE', { idleTimeoutMs: 60, backstopMs: 5000 }, fixedChunkStream(2));
    await scenario('CAP', { idleTimeoutMs: 5000, backstopMs: 80 }, new Readable({ read() {} }));
    console.log('DONE');
  })();
`;

test('idle/cap timers mantêm o loop vivo até o settle nomeado, mesmo sem socket', { timeout: 30000 }, async () => {
  const result = await runChild(childScript);
  const output = result.out;
  assert.equal(result.code, 0, 'filho deve sair limpo: ' + result.err);
  assert.match(output, /IDLE:REJECTED:.*idle timeout/, 'idle deve rejeitar nomeado antes do loop drenar');
  assert.match(output, /CAP:REJECTED:.*limite total de 80 ms/, 'backstop deve rejeitar nomeado antes do loop drenar');
  assert.match(output, /DONE/, 'as duas rejeições nomeadas devem ser observadas');
});
