'use strict';

/**
 * Main-process event-loop watchdog.
 *
 * The production hang fired a 30 000 ms startup timer 34 219 ms late (4.2 s of
 * pure loop blockage) — so this module must (a) detect the delay from the tick
 * gap itself, (b) attribute it to a stack frame, and (c) cost nothing when the
 * env flag is absent.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startLoopWatch,
  loopWatchEnabled,
  firstStackFrame,
} = require('../src/main/loop-watch');

test('loop-watch reports a stall with the stack frame that caused it', async () => {
  const logs = [];
  const stack = 'Error: loop-watch\n    at busyWork (C:\\app\\src\\heavy.ts:42:9)\n    at main (C:\\app\\src\\main.ts:10:1)';
  // Injected clock: first call sets the baseline, second call reports 4.2s late.
  let call = 0;
  const stop = startLoopWatch({
    intervalMs: 10,
    thresholdMs: 50,
    log: (line) => logs.push(line),
    now: () => {
      call++;
      if (call === 1) return 0n;
      return BigInt(4_200_000_000); // 4.2s
    },
    captureStack: () => stack,
    maxAlerts: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  stop();

  assert.equal(logs.length, 1, `expected one alert, got ${JSON.stringify(logs)}`);
  assert.match(logs[0], /bloqueio de 4190ms/);
  assert.match(logs[0], /heavy\.ts:42/);
});

test('loop-watch stays silent below the threshold', async () => {
  const logs = [];
  let call = 0;
  const stop = startLoopWatch({
    intervalMs: 10,
    thresholdMs: 50,
    log: (line) => logs.push(line),
    now: () => {
      call++;
      return BigInt(call * 11_000_000); // 11ms per tick: 1ms over the interval
    },
    captureStack: () => 'at nothing',
    maxAlerts: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 45));
  stop();
  assert.deepEqual(logs, []);
});

test('loop-watch caps the alert count so a permanently busy loop cannot spam the log', async () => {
  const logs = [];
  let call = 0;
  const stop = startLoopWatch({
    intervalMs: 5,
    thresholdMs: 1,
    log: (line) => logs.push(line),
    now: () => {
      call++;
      return BigInt(call * 1_000_000_000); // 1s per tick
    },
    captureStack: () => 'at busy',
    maxAlerts: 2,
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  stop();
  assert.equal(logs.length, 2);
});

test('firstStackFrame skips the watchdog itself', () => {
  const stack = [
    'Error: loop-watch',
    '    at firstStackFrame (G:\\app\\src\\main\\loop-watch.ts:12:5)',
    '    at Object.<anonymous> (G:\\app\\src\\cfapi\\folder-status.ts:97:20)',
  ].join('\n');
  assert.match(firstStackFrame(stack), /folder-status\.ts:97/);
});

test('loop-watch is opt-in through TELEVAULT_LOOP_WATCH', () => {
  assert.equal(loopWatchEnabled({}), false);
  assert.equal(loopWatchEnabled({ TELEVAULT_LOOP_WATCH: '' }), false);
  assert.equal(loopWatchEnabled({ TELEVAULT_LOOP_WATCH: '0' }), false);
  assert.equal(loopWatchEnabled({ TELEVAULT_LOOP_WATCH: 'false' }), false);
  assert.equal(loopWatchEnabled({ TELEVAULT_LOOP_WATCH: '1' }), true);
  assert.equal(loopWatchEnabled({ TELEVAULT_LOOP_WATCH: 'yes' }), true);
});
