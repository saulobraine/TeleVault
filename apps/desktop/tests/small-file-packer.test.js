'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const {
  SmallFilePacker,
  crc32Of,
  SMALL_FILE_THRESHOLD,
  PACK_MAX_BYTES,
  PACK_WINDOW_MS,
} = require('../src/telegram/small-file-packer');

// Relógio/timer determinístico, no mesmo estilo do IndexSyncScheduler.
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (id) => { timers.delete(id); },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (due === null || timer.at < timers.get(due).at)) due = id;
        }
        if (due === null) break;
        const timer = timers.get(due);
        timers.delete(due);
        now = timer.at;
        timer.fn();
      }
      now = target;
    },
  };
}

test('constantes do pacote', () => {
  assert.equal(SMALL_FILE_THRESHOLD, 256 * 1024);
  assert.equal(PACK_MAX_BYTES, 4 * 1024 * 1024);
  assert.equal(PACK_WINDOW_MS, 5000);
});

test('size trigger: cruzar PACK_MAX_BYTES esvazia um container com todas as entradas', () => {
  const batches = [];
  const packer = new SmallFilePacker({ onFlush: (batch) => batches.push(batch) });
  const chunk = 1_100_000; // 3 adições ficam < 4 MiB; a 4a cruza o teto
  for (let i = 0; i < 3; i += 1) packer.add(`f${i}.bin`, Buffer.alloc(chunk, i));
  assert.equal(batches.length, 0);
  assert.equal(packer.pendingBytes(), 3 * chunk);
  packer.add('f3.bin', Buffer.alloc(chunk, 3));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].entries.map((e) => e.name), ['f0.bin', 'f1.bin', 'f2.bin', 'f3.bin']);
  assert.equal(packer.pendingBytes(), 0);
  const parsed = SmallFilePacker.parseContainer(batches[0].buffer);
  assert.equal(parsed.entries.length, 4);
  assert.equal(parsed.payload.length, 4 * chunk);
});

test('window trigger: avançar PACK_WINDOW_MS esvazia via onFlush', () => {
  const clock = fakeTimers();
  const batches = [];
  const packer = new SmallFilePacker({
    onFlush: (batch) => batches.push(batch),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  packer.add('a.txt', Buffer.from('hello'));
  assert.equal(batches.length, 0);
  clock.advance(PACK_WINDOW_MS - 1);
  assert.equal(batches.length, 0);
  clock.advance(1);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].entries.map((e) => e.name), ['a.txt']);
  assert.equal(packer.pendingBytes(), 0);
});

test('parseContainer recupera os bytes exatos e o crc32 de cada entrada', () => {
  const packer = new SmallFilePacker({ onFlush: () => {} });
  const samples = [Buffer.from(''), Buffer.from('a'.repeat(1000)), randomBytes(4096)];
  const added = samples.map((sample, i) => packer.add(`s${i}`, sample));
  const batch = packer.flush();
  assert.ok(batch);
  const { entries, payload } = SmallFilePacker.parseContainer(batch.buffer);
  assert.equal(entries.length, samples.length);
  entries.forEach((entry, i) => {
    assert.equal(entry.name, `s${i}`);
    assert.deepEqual(payload.subarray(entry.offset, entry.offset + entry.length), samples[i]);
    assert.equal(entry.crc32, added[i].crc32);
    assert.equal(entry.crc32, crc32Of(samples[i]));
  });
  assert.deepEqual(payload, Buffer.concat(samples));
});

test('parseContainer rejeita crc32 corrompido', () => {
  const packer = new SmallFilePacker({ onFlush: () => {} });
  packer.add('x.bin', Buffer.from('dados intactos'));
  const batch = packer.flush();
  const corrupted = Buffer.from(batch.buffer);
  corrupted[corrupted.length - 1] ^= 0xff;
  assert.throws(() => SmallFilePacker.parseContainer(corrupted), /CRC32/);
});

test('rejeita entrada maior que o máximo e flush vazio retorna null', () => {
  const packer = new SmallFilePacker({ onFlush: () => {}, maxBytes: 64 });
  assert.equal(packer.flush(), null);
  assert.equal(packer.pendingBytes(), 0);
  assert.throws(() => packer.add('big.bin', Buffer.alloc(65)), /excede o máximo/);
  assert.equal(packer.pendingBytes(), 0);
});

test('preserva nome não-ASCII no container', () => {
  const packer = new SmallFilePacker({ onFlush: () => {} });
  const name = 'relatório-ção-中文-📁.txt';
  packer.add(name, Buffer.from('conteúdo'));
  const batch = packer.flush();
  const { entries, payload } = SmallFilePacker.parseContainer(batch.buffer);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, name);
  assert.deepEqual(payload.subarray(entries[0].offset, entries[0].offset + entries[0].length), Buffer.from('conteúdo'));
});
