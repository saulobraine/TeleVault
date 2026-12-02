'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DriveServer } = require('../src/webdav');

// _track: progresso monotônico + velocidade INSTANTÂNEA (não média desde o início).
test('_track.set é monotônico e a velocidade é instantânea (EWMA 0,7/0,3, amostras >= 250 ms)', () => {
  const realNow = Date.now;
  let relogio = 1_000_000;
  Date.now = () => relogio;
  try {
    const t = DriveServer.prototype._track.call({ active: new Map(), onActivity() {} }, 'enviando', 'x.bin', 1_000_000);
    assert.equal(t.speedBps, 0);

    t.set(100_000);
    assert.equal(t.done, 100_000);
    relogio += 100; // < 250 ms: ainda não amostra
    t.set(200_000);
    assert.equal(t.done, 200_000);
    assert.equal(t.speedBps, 0);

    relogio += 150; // 250 ms desde a criação: 1a amostra, inst = 300000 B / 0,25 s
    t.set(300_000);
    assert.equal(t.speedBps, 1_200_000 * 0.3);

    relogio += 250; // inst = 100000 B / 0,25 s = 400000 B/s
    t.set(400_000);
    assert.equal(t.speedBps, 360_000 * 0.7 + 400_000 * 0.3);

    relogio += 250; // valor menor não regride o progresso
    t.set(1);
    assert.equal(t.done, 400_000);

    relogio += 4000; // parado > 3 s: zera (a média acumulada ainda daria ~88 kB/s)
    t.set(400_000);
    assert.equal(t.speedBps, 0);
    assert.ok(t.done / ((relogio - t.started) / 1000) > 1000, 'a média acumulada seguiria alta');

    relogio += 250; // retomou, mas a 1a amostra ainda zera (o intervalo anterior era stall)
    t.set(450_000);
    assert.equal(t.speedBps, 0);

    relogio += 250; // 2a amostra após retomar: inst = 50000 B / 0,25 s
    t.set(500_000);
    assert.equal(t.speedBps, 200_000 * 0.3);
  } finally {
    Date.now = realNow;
  }
});
