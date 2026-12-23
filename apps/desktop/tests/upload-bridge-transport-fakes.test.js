'use strict';
// Pure-fake transport regressions for CfApiRemoteBridge._send:
// - server close without response end after 200+frames must reject, never resolve 200;
// - idle timeout and total backstop must destroy client stream/request/response;
// - UTF-8 error detail split across chunks must be decoded without corruption.
// No network, no disk: http.request is injected with an in-memory fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable, Writable } = require('node:stream');
const { CfApiRemoteBridge } = require('../src/cfapi/upload-bridge');

class FakeRequest extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.destroyCalls = 0;
  }

  _write(chunk, _encoding, callback) {
    this.chunks.push(chunk);
    callback();
  }

  _destroy(error, callback) {
    this.destroyCalls += 1;
    callback(error);
  }
}

class FakeResponse extends EventEmitter {
  constructor(statusCode = 200, headers = {}) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
    this.complete = false;
    this.destroyed = false;
    this.destroyCalls = 0;
  }

  destroy(error) {
    this.destroyCalls += 1;
    if (this.destroyed) return this;
    this.destroyed = true;
    this.emit('close');
    if (error) this.emit('error', error);
    return this;
  }

  write(chunk) {
    this.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  end(chunk) {
    if (chunk !== undefined) this.write(chunk);
    this.complete = true;
    this.emit('end');
    this.emit('close');
  }

  closeWithoutEnd() {
    this.complete = false;
    this.destroyed = true;
    this.emit('close');
  }
}

function fakeTransport() {
  const state = {
    request: null,
    responseCallback: null,
    calls: [],
  };
  const transport = (url, options, callback) => {
    state.request = new FakeRequest();
    state.responseCallback = callback;
    state.calls.push({ url: String(url), options });
    return state.request;
  };
  state.respond = (response) => {
    assert.ok(state.responseCallback, 'transporte fake precisa ter recebido a requisição');
    state.responseCallback(response);
  };
  return { transport, state };
}

function bridgeFor(transport, extra = {}) {
  return new CfApiRemoteBridge({
    syncRootPath: 'C:\\Sync',
    baseUrl: 'http://fake.invalid',
    token: 'tok',
    send: async () => ({ ok: true }),
    log: () => {},
    httpRequest: transport,
    ...extra,
  });
}

function burstStream(chunks, chunkSize = 8192) {
  const data = Buffer.alloc(chunkSize, 0x61);
  let index = 0;
  return new Readable({
    read() {
      if (index < chunks) {
        index += 1;
        this.push(data);
        return;
      }
      this.push(null);
    },
  });
}

function fixedChunkStream(chunks, chunkSize = 8192) {
  const data = Buffer.alloc(chunkSize, 0x61);
  let index = 0;
  return new Readable({
    read() {
      if (index >= chunks) return;
      index += 1;
      this.push(data);
    },
  });
}

test('servidor fecha socket sem end após 200 e frames: rejeita, nunca resolve 200', async () => {
  const fake = fakeTransport();
  const stream = burstStream(3);
  const bridge = bridgeFor(fake.transport, { idleTimeoutMs: 500, backstopMs: 5000 });
  const pending = bridge._send('PUT', '/fecha-sem-end.bin', {
    stream,
    headers: { 'Content-Length': String(3 * 8192) },
    contentLength: 3 * 8192,
  });
  const response = new FakeResponse(200, {
    'Content-Type': 'text/plain',
    'X-TeleVault-Progress-Stream': '1',
  });
  fake.state.respond(response);
  for (let frameIndex = 0; frameIndex < 210; frameIndex++) {
    response.write(`: progress part:0/1 seq:${frameIndex}\n`);
  }
  response.closeWithoutEnd();
  await assert.rejects(
    pending,
    /conexão encerrada antes do fim da resposta|resposta interrompida/,
  );
  assert.equal(response.complete, false);
});

test('idle timeout destrói req/res/stream do cliente', async () => {
  const fake = fakeTransport();
  const stream = fixedChunkStream(2);
  const bridge = bridgeFor(fake.transport, { idleTimeoutMs: 60, backstopMs: 5000 });
  const pending = bridge._send('PUT', '/idle-fake.bin', {
    stream,
    headers: { 'Content-Length': '32768' },
    contentLength: 32768,
  });
  const response = new FakeResponse(200, {
    'Content-Type': 'text/plain',
    'X-TeleVault-Progress-Stream': '1',
  });
  fake.state.respond(response);
  response.write(': progress part:-1/0\n');
  await assert.rejects(pending, /sem progresso.*idle timeout/);
  assert.equal(stream.destroyed, true, 'stream do cliente destruído');
  assert.equal(fake.state.request.destroyed, true, 'request destruído');
  assert.equal(response.destroyed, true, 'resposta destruída');
});

test('backstop total destrói req/res/stream do cliente', async () => {
  const fake = fakeTransport();
  const stream = new Readable({ read() {} });
  const bridge = bridgeFor(fake.transport, { idleTimeoutMs: 50, backstopMs: 80 });
  const pending = bridge._send('PUT', '/cap-fake.bin', {
    stream,
    headers: { 'Content-Length': '8192' },
    contentLength: 8192,
  });
  const response = new FakeResponse(200, {
    'Content-Type': 'text/plain',
    'X-TeleVault-Progress-Stream': '1',
  });
  fake.state.respond(response);
  response.write(': progress part:-1/0\n');
  await assert.rejects(pending, /limite total de 80 ms/);
  assert.equal(stream.destroyed, true, 'stream do cliente destruído');
  assert.equal(fake.state.request.destroyed, true, 'request destruído');
  assert.equal(response.destroyed, true, 'resposta destruída');
});

test('detalhe de erro com acento partido entre chunks é decodificado sem corrupção', async () => {
  const fake = fakeTransport();
  const stream = burstStream(3);
  const bridge = bridgeFor(fake.transport, { idleTimeoutMs: 500, backstopMs: 5000 });
  const pending = bridge._send('PUT', '/utf8.bin', {
    stream,
    headers: { 'Content-Length': String(3 * 8192) },
    contentLength: 3 * 8192,
  });
  const response = new FakeResponse(200, {
    'Content-Type': 'text/plain',
    'X-TeleVault-Progress-Stream': '1',
  });
  fake.state.respond(response);
  const frame = Buffer.from(': progress error falha na conexão ação\n', 'utf8');
  const splitAt = frame.indexOf(Buffer.from('ç', 'utf8')) + 1;
  response.write(frame.subarray(0, splitAt));
  response.write(frame.subarray(splitAt));
  response.end();
  await assert.rejects(pending, (error) => {
    assert.match(error.message, /falha na conexão ação/, error.message);
    return true;
  });
});
