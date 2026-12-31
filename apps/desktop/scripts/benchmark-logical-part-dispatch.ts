#!/usr/bin/env node
'use strict';

import { performance } from 'node:perf_hooks';
import { GlobalBotScheduler } from '../src/telegram/global-bot-scheduler';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runSingleFlow(concurrency: number, botCount = 4, partCount = 16, serviceMs = 35) {
  const scheduler = new GlobalBotScheduler(Date.now, 512);
  for (let index = 0; index < botCount; index++) {
    scheduler.registerBot({ id: `bot-${index + 1}`, identity: `benchmark-credential-${index + 1}` });
  }
  const activeByBot = new Map();
  let peak = 0;
  let nextPart = 0;
  const started = performance.now();
  const worker = async () => {
    for (;;) {
      const partIndex = nextPart++;
      if (partIndex >= partCount) return;
      const reservation = await scheduler.acquire({ flowId: 'benchmark-file', partIndex });
      const active = (activeByBot.get(reservation.botId) || 0) + 1;
      activeByBot.set(reservation.botId, active);
      if (active > 1) throw new Error(`capacity invariant violated for ${reservation.botId}`);
      peak = Math.max(peak, scheduler.getSnapshot().active);
      await sleep(serviceMs);
      activeByBot.set(reservation.botId, activeByBot.get(reservation.botId) - 1);
      scheduler.release(reservation);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const elapsedMs = performance.now() - started;
  const snapshot = scheduler.getSnapshot();
  scheduler.shutdown();
  if (snapshot.active !== 0 || snapshot.queued !== 0) throw new Error('scheduler leaked reservations or waiters');
  return { concurrency, botCount, partCount, serviceMs, elapsedMs: Number(elapsedMs.toFixed(1)), partsPerSecond: Number((partCount * 1000 / elapsedMs).toFixed(2)), peakActiveBots: peak };
}

async function runFairness(flowCount = 4, partsPerFlow = 6, botCount = 2, serviceMs = 20) {
  const scheduler = new GlobalBotScheduler(Date.now, 512);
  for (let index = 0; index < botCount; index++) {
    scheduler.registerBot({ id: `fair-bot-${index + 1}`, identity: `fair-credential-${index + 1}` });
  }
  const startedAt = performance.now();
  const firstStart = new Map();
  const worker = async (flowIndex: number) => {
    for (let partIndex = 0; partIndex < partsPerFlow; partIndex++) {
      const reservation = await scheduler.acquire({ flowId: `flow-${flowIndex}`, partIndex });
      if (!firstStart.has(flowIndex)) firstStart.set(flowIndex, performance.now() - startedAt);
      await sleep(serviceMs);
      scheduler.release(reservation);
    }
  };
  await Promise.all(Array.from({ length: flowCount }, (_, index) => worker(index)));
  const waits = [...firstStart.values()];
  const result = { flowCount, partsPerFlow, botCount, firstStartMs: waits.map((value) => Number(value.toFixed(1))), maxFirstStartSpreadMs: Number((Math.max(...waits) - Math.min(...waits)).toFixed(1)) };
  scheduler.shutdown();
  return result;
}


async function runFloodIsolation() {
  const scheduler = new GlobalBotScheduler();
  scheduler.registerBot({ id: 'flood-bot-1', identity: 'flood-credential-1' });
  scheduler.registerBot({ id: 'flood-bot-2', identity: 'flood-credential-2' });
  const first = await scheduler.acquire({ flowId: 'flood-flow', partIndex: 0 });
  scheduler.reportFloodWait(first.botId, 1);
  scheduler.release(first);
  const next = await scheduler.acquire({ flowId: 'flood-flow', partIndex: 1 });
  const result = { cooledBot: first.botId, nextPartBot: next.botId, bypassedCooldown: next.botId !== first.botId };
  scheduler.release(next);
  scheduler.shutdown();
  if (!result.bypassedCooldown) throw new Error('cooldown isolation invariant violated');
  return result;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

(async () => {
  const throughput = [];
  for (const concurrency of [1, 2, 4, 8]) {
    const runs = [];
    for (let iteration = 0; iteration < 5; iteration++) runs.push(await runSingleFlow(concurrency));
    throughput.push({
      concurrency,
      effectiveConcurrency: Math.min(concurrency, 4),
      runs: runs.length,
      medianElapsedMs: Number(median(runs.map((run) => run.elapsedMs)).toFixed(1)),
      medianPartsPerSecond: Number(median(runs.map((run) => run.partsPerSecond)).toFixed(2)),
      peakActiveBots: Math.max(...runs.map((run) => run.peakActiveBots)),
    });
  }
  const fairness = await runFairness();
  const floodIsolation = await runFloodIsolation();
  process.stdout.write(`${JSON.stringify({ benchmark: 'logical-part-dispatch', synthetic: true, throughput, fairness, floodIsolation }, null, 2)}\n`);
})().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
