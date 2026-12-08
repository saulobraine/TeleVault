'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('renderer thumbnail result cache bounds positive and negative entries and evicts least-recently-used', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/modules/files-view.js'), 'utf8');
  const context = { TeleVaultUI: { Formatters: {} }, console, setTimeout, clearTimeout, Map };
  vm.runInNewContext(source, context, { filename: 'files-view.js' });
  const Cache = context.TeleVaultUI.ThumbnailResultCache;
  const cache = new Cache(2);
  cache.set('positive-a', 'data:image/png;base64,AA==');
  cache.set('negative', null);
  assert.equal(cache.get('positive-a'), 'data:image/png;base64,AA=='); // refresh LRU
  cache.set('positive-b', 'data:image/jpeg;base64,AA==');
  assert.equal(cache.has('negative'), false, 'negative fallback entries count toward the same bound');
  assert.equal(cache.has('positive-a'), true);
  assert.equal(cache.size, 2);
});
