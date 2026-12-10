'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TelemetryCollector } = require('../src/engine/telemetry-collector');

test('TelemetryCollector.collect com isNativeMode: true combina vfsMeta real, nativePendingOps e active+queued', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-tel-native-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const vfsMetaDir = path.join(dir, 'cache', 'vfsMeta', '：webdav{60LBI}');
  fs.mkdirSync(vfsMetaDir, { recursive: true });
  fs.writeFileSync(path.join(vfsMetaDir, 'a.json'), JSON.stringify({ Dirty: true }));

  const collector = new TelemetryCollector();
  const opts = {
    dataDir: dir,
    cacheDir: path.join(dir, 'cache'),
    index: { allNodes: () => [] },
    status: 'montado',
    tg: null,
    webdavServer: {
      active: new Map([['u1', { type: 'enviando', name: 'a.bin', speedBps: 100 }]]),
      _uploadQueue: [{ id: 'q1' }, { id: 'q2' }],
    },
    isStopping: () => false,
    onChange: () => {},
    isNativeMode: true,
    nativePendingOps: 2,
  };

  collector.collect(opts);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const snap = collector.collect(opts);
  assert.equal(collector._pendingVfsCount, 1);
  assert.equal(snap.pendingSyncCount, 3, 'Deve usar max(vfs=1, nativePendingOps=2, active=1 + queued=2) = 3');

  const snapIdle = collector.collect({
    ...opts,
    webdavServer: { active: new Map(), _uploadQueue: [] },
    nativePendingOps: 5,
  });
  assert.equal(snapIdle.pendingSyncCount, 5);
});
