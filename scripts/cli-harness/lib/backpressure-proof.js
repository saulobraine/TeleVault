'use strict';
// Equivalence probe for the backpressure test chunk-count swap (200 -> 50).
// Correct impl (real writeChunksWithBackpressure) must keep peakAhead <= 3;
// a broken producer that ignores drain must exceed 3 at N=50, proving the
// assertion stays falsifiable with fewer chunks. Utility outside
// FLOW_LOADERS; reproduce: node lib/backpressure-proof.js
const { Writable } = require('node:stream');
const { loadDesktopModule } = require('./paths');
const { writeChunksWithBackpressure } = loadDesktopModule('scripts/televault-cli.js');

function makeSlowStream(counters) {
  return new Writable({
    highWaterMark: 16 * 1024,
    write(_chunk, _encoding, callback) {
      setTimeout(() => { counters.completedWrites++; callback(); }, 2);
    },
  });
}

async function runCorrect() {
  const counters = { produced: 0, completedWrites: 0, peakAhead: 0 };
  async function* source() {
    for (let index = 0; index < 50; index++) {
      counters.produced++;
      counters.peakAhead = Math.max(counters.peakAhead, counters.produced - counters.completedWrites);
      yield Buffer.alloc(16 * 1024, index);
    }
  }
  await writeChunksWithBackpressure(makeSlowStream(counters), source());
  return counters;
}

async function runBroken() {
  const counters = { produced: 0, completedWrites: 0, peakAhead: 0 };
  async function* source() {
    for (let index = 0; index < 50; index++) {
      counters.produced++;
      counters.peakAhead = Math.max(counters.peakAhead, counters.produced - counters.completedWrites);
      yield Buffer.alloc(16 * 1024, index);
    }
  }
  const stream = makeSlowStream(counters);
  for await (const chunk of source()) stream.write(chunk); // ignores backpressure
  await new Promise((resolve) => stream.end(resolve));
  return counters;
}

(async () => {
  const ok = await runCorrect();
  const broken = await runBroken();
  console.log(JSON.stringify({ correct: ok, broken }));
  const pass = ok.produced === 50 && ok.completedWrites === 50 && ok.peakAhead <= 3 && broken.peakAhead > 3;
  console.log(pass ? 'PROOF PASS' : 'PROOF FAIL');
  process.exitCode = pass ? 0 : 1;
})();
