'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CfApiRuntime } = require('../src/main/cfapi-runtime');
const { SyncJournalStore } = require('../src/cfapi/sync-journal');

test('reclaim single-flight: 2 chamadas concorrentes disparam 1 walk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-reclaim-sf-'));
  try {
    let walks = 0;
    let releaseWalk;
    const runtime = Object.create(CfApiRuntime.prototype);
    runtime._manager = {
      async sendCommand(cmd) {
        if (cmd.action === 'getDiskAllocationStats') {
          walks += 1;
          await new Promise((resolve) => { releaseWalk = resolve; });
          return { totalAllocatedBytes: 0, hydratedFiles: [] };
        }
        return {};
      },
    };
    runtime._journal = new SyncJournalStore(path.join(dir, 'j.json'));
    runtime._cacheEvictor = { async evictIfNeeded() { return []; } };
    runtime._folderStatus = null;
    runtime._cfg = { syncRootPath: dir, log: () => {} };
    runtime._engine = { config: {} };

    const p1 = runtime._reclaimCache('upload');
    const p2 = runtime._reclaimCache('download');
    assert.equal(p1, p2, 'segunda chamada concorrente deve juntar a em voo');
    releaseWalk();
    await Promise.all([p1, p2]);
    assert.equal(walks, 1);

    // Apos concluir, nova chamada volta a andar (single-flight nao vira trava).
    const p3 = runtime._reclaimCache('upload');
    assert.notEqual(p3, p1);
    releaseWalk();
    await p3;
    assert.equal(walks, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
