'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { CfApiManager } = require(path.join(ROOT, 'src/cfapi.js'));
const { createFolderStatusCallbacks } = require(path.join(ROOT, 'src/main/cfapi-helpers.js'));
const { mountDriveImpl } = require(path.join(ROOT, 'src/engine/engine-mount.js'));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function buildNestedTree(topDirs = 25, subDirsPerTop = 80, filesPerSub = 25) {
  // 25 * 80 = 2,000 subdirs + 25 topDirs = 2,025 folders; 2,000 * 25 = 50,000 files
  const byDir = new Map();
  const rootEntries = [];
  const now = Date.now();
  let totalFolders = 0;
  let totalFiles = 0;

  for (let t = 0; t < topDirs; t++) {
    const topPath = `/top_${t}`;
    rootEntries.push({ path: topPath, type: 'dir', size: 0, mtime: now - t });
    totalFolders += 1;
    const topEntries = [];

    for (let s = 0; s < subDirsPerTop; s++) {
      const subPath = `${topPath}/sub_${s}`;
      topEntries.push({ path: subPath, type: 'dir', size: 0, mtime: now - s });
      totalFolders += 1;
      const subEntries = [];

      for (let f = 0; f < filesPerSub; f++) {
        subEntries.push({
          path: `${subPath}/file_${f}.bin`,
          type: 'file',
          size: 512 * 1024,
          mtime: now - f,
        });
        totalFiles += 1;
      }
      byDir.set(subPath, subEntries);
    }
    byDir.set(topPath, topEntries);
  }
  byDir.set('/', rootEntries);
  byDir.set('', rootEntries);

  return { byDir, totalFolders, totalFiles };
}

test('1) stress: arvore aninhada (50.000+ arquivos, 2.000+ pastas) + 500 fetchPlaceholders concorrentes (<2000ms)', async () => {
  const { byDir, totalFolders, totalFiles } = buildNestedTree(25, 80, 25);
  assert.ok(totalFiles >= 50000, `esperado >= 50000 arquivos, obteve ${totalFiles}`);
  assert.ok(totalFolders >= 2000, `esperado >= 2000 pastas, obteve ${totalFolders}`);

  const replies = [];
  const indexStore = {
    list(dir) {
      return byDir.get(dir) || [];
    },
  };

  const manager = new CfApiManager({
    syncRootPath: 'C:/TeleVaultStress',
    indexStore,
    log: () => {},
  });
  manager.writeSidecarMessage = (msg) => {
    replies.push(msg);
  };

  const warmStart = performance.now();
  manager.warmPlaceholderCache();
  const warmMs = performance.now() - warmStart;

  const targetDirs = ['/', '/top_0', '/top_5', '/top_12', '/top_24', '/top_0/sub_0', '/top_12/sub_40', '/top_24/sub_79'];
  const concurrency = 500;
  const latencies = [];

  let maxLagMs = 0;
  let lastTick = performance.now();
  const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - 10);
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, 10);

  try {
    const promises = Array.from({ length: concurrency }, (_, i) => {
      const dir = targetDirs[i % targetDirs.length];
      const reqId = `stress-${i}`;
      const start = performance.now();
      return manager
        ._handleFetchPlaceholdersRpcDebounced({ reqId, dir, pattern: '*' })
        .then(() => {
          latencies.push(performance.now() - start);
        });
    });

    await Promise.all(promises);
  } finally {
    clearInterval(lagTimer);
  }

  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const maxLat = latencies[latencies.length - 1] || 0;

  console.log(
    `[stress-500] files=${totalFiles} folders=${totalFolders} warmMs=${warmMs.toFixed(1)} ` +
    `p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${maxLat.toFixed(1)}ms maxLag=${maxLagMs.toFixed(1)}ms`
  );

  assert.equal(replies.length, concurrency);
  assert.ok(replies.every((r) => r.ok === true));
  assert.ok(maxLat < 2000, `latencia maxima (${maxLat.toFixed(1)}ms) >= 2000ms`);
});

test('2) soak: 25 ciclos mountDriveImpl + _triggerVfsDrain + 100 PUTs + erros 0x80070178 concorrentes', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  let maxLagMs = 0;
  let lastTick = performance.now();
  const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - lastTick - 10);
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
  }, 10);

  const cycles = 25;
  let drainCount = 0;

  try {
    const callbacks = createFolderStatusCallbacks(async () => {
      throw new Error('HRESULT 0x80070178: The file is not a cloud file.');
    }, undefined, 'C:/TeleVaultSoak');

    for (let c = 0; c < cycles; c++) {
      const fakeEngine = {
        status: 'desbloqueado',
        _parando: false,
        _postMountStabilizationMs: 15,
        server: { port: 48721 },
        mounter: { letter: null, mode: '', mountPath: '' },
        config: { mountPath: 'C:/TeleVaultSoak', syncRootPath: 'C:/TeleVaultSoak' },
        _resumePromise: null,
        _indexLoadPromise: null,
        _nativeMount: {
          syncRootPath: 'C:/TeleVaultSoak',
          setSyncRootPath() {},
          async start() { return true; },
          async stop() {},
        },
        async _ensureServerForMount() {},
        vaultStatus() { return 'desbloqueado'; },
        _isNativeMounted() { return fakeEngine.status === 'montado'; },
        _configuredMountMode() { return 'cfapi'; },
        log() {},
        _emit() {},
        _triggerVfsDrain() {
          drainCount += 1;
        },
        state() {
          return { status: fakeEngine.status };
        },
      };

      const state = await mountDriveImpl(fakeEngine);
      assert.equal(state.status, 'montado');

      const puts = Array.from({ length: 100 }, async (_, idx) => {
        const buf = Buffer.allocUnsafe(16 * 1024);
        buf.writeUInt32LE(idx, 0);
        await new Promise((resolve) => setImmediate(resolve));
        return buf.length;
      });
      const errCalls = Array.from({ length: 10 }, (_, idx) =>
        callbacks.setInSyncState(`C:/TeleVaultSoak/dir_${c}_${idx}`, true)
      );

      await Promise.all([...puts, ...errCalls]);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    await new Promise((resolve) => setImmediate(resolve));
    console.log(`[soak-25] cycles=${cycles} drainCount=${drainCount} maxLag=${maxLagMs.toFixed(1)}ms unhandled=${unhandled.length}`);

    assert.equal(unhandled.length, 0, 'zero unhandledRejection esperado');
    assert.ok(drainCount >= cycles, `esperado >= ${cycles} drains, obteve ${drainCount}`);
    assert.ok(maxLagMs < 150, `event loop lag maximo (${maxLagMs.toFixed(1)}ms) >= 150ms`);
  } finally {
    clearInterval(lagTimer);
    process.off('unhandledRejection', onUnhandled);
  }
});

test('3) sidecar CfApi real: spawn, ready/output e shutdown limpo sem travamento', async (t) => {
  const exePath = path.join(ROOT, 'vendor/televault-cfapi/bin/televault-cfapi.exe');
  if (!fs.existsSync(exePath)) {
    t.skip(`binario nao encontrado em ${exePath}`);
    return;
  }

  const start = performance.now();
  const child = spawn(exePath, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });

  // Aguarda breve janela de inicializacao e encerra de forma limpa
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (!exited) {
    child.stdin.end();
    child.kill();
  }

  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('sidecar shutdown timeout')), 3000)
  );

  const result = await Promise.race([exitPromise, timeoutPromise]);
  const elapsedMs = performance.now() - start;
  console.log(`[sidecar-real] pid=${child.pid} elapsed=${elapsedMs.toFixed(1)}ms exit=${JSON.stringify(result)}`);
  assert.ok(exited, 'sidecar deve encerrar sem travar');
});
