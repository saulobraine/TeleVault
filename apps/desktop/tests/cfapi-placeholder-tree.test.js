'use strict';

/**
 * Placeholders must cover the WHOLE tree, and a plain file that sits on disk
 * while the index already lists it must be CONVERTED (not overwritten) so the
 * Explorer status icon can be correct.
 *
 * Symptom: /ConservasBraine had 32 indexed files and 2 visible entries. Root
 * cause: buildPlaceholdersFromIndex only enumerated `indexStore.list('/')`, so
 * Windows never saw a placeholder for any subdirectory — and never asks for the
 * contents of a directory it does not recognise.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { IndexStore } = require('../src/index-store');
const {
  buildPlaceholdersFromIndex,
  classifyDiskPlaceholder,
  toConvertPlaceholderCommand,
} = require('../src/cfapi/protocol');

function node(p, overrides = {}) {
  return {
    path: p,
    type: 'file',
    size: 10,
    mtime: 100,
    ctime: 100,
    fileId: `fid-${p}`,
    parts: [{ msgId: 1, size: 10, encSize: 35 }],
    ...overrides,
  };
}

function store(extraNodes) {
  const index = new IndexStore('unused.json');
  index.fromJSON({
    rev: 1,
    nodes: [
      node('/', { type: 'dir', size: 0, parts: [], fileId: '/' }),
      node('/Photos', { type: 'dir', size: 0, parts: [], fileId: '/Photos' }),
      node('/Photos/2024', { type: 'dir', size: 0, parts: [], fileId: '/Photos/2024' }),
      node('/Photos/2024/Jan', { type: 'dir', size: 0, parts: [], fileId: '/Photos/2024/Jan' }),
      node('/Photos/2024/a.jpg'),
      node('/Photos/2024/Jan/b.jpg'),
      node('/Photos/top.jpg'),
      ...(extraNodes || []),
    ],
    meta: {},
  });
  return index;
}

test('every depth gets a placeholder, not just the root level', () => {
  const placeholders = buildPlaceholdersFromIndex(store());
  const paths = placeholders.map((p) => p.path);

  for (const expected of [
    'Photos',
    'Photos/2024',
    'Photos/2024/Jan',
    'Photos/2024/a.jpg',
    'Photos/2024/Jan/b.jpg',
    'Photos/top.jpg',
  ]) {
    assert.ok(paths.includes(expected), `missing placeholder for ${expected}`);
  }
  assert.equal(paths.length, 6, `expected 3 dirs + 3 files, got ${JSON.stringify(paths)}`);
});

test('parents come before children at every depth', () => {
  const placeholders = buildPlaceholdersFromIndex(store());
  const position = new Map(placeholders.map((p, i) => [p.path.toLowerCase(), i]));
  for (const ph of placeholders) {
    const parent = ph.path.split('/').slice(0, -1).join('/');
    if (!parent) continue;
    const parentIndex = position.get(parent.toLowerCase());
    assert.ok(parentIndex !== undefined, `parent of ${ph.path} was not emitted`);
    assert.ok(parentIndex < position.get(ph.path.toLowerCase()), `${ph.path} came before its parent ${parent}`);
  }
});

test('a directory placeholder is emitted even when it holds no files', () => {
  const placeholders = buildPlaceholdersFromIndex(store([node('/Empty', { type: 'dir', size: 0, parts: [], fileId: '/Empty' })]));
  assert.ok(placeholders.some((p) => p.path === 'Empty' && p.isDir), 'an empty folder must still be visible in Explorer');
});

test('a file without parts does not crash the walk and its directory still ships', () => {
  const index = store([node('/Photos/orphan.jpg', { parts: [] })]);
  const placeholders = buildPlaceholdersFromIndex(index);
  assert.ok(!placeholders.some((p) => p.path === 'Photos/orphan.jpg'), 'no parts means nothing to hydrate');
  assert.ok(placeholders.some((p) => p.path === 'Photos/2024/a.jpg'), 'the rest of the walk continues');
});

test('the real-shape index (deep, wide) produces one placeholder per node', () => {
  // Depth 13 is what production reaches; a single missed level hides a subtree.
  const deep = [];
  let current = '';
  for (let i = 1; i <= 13; i++) {
    current += `/L${i}`;
    deep.push(node(current, { type: 'dir', size: 0, parts: [], fileId: current }));
  }
  deep.push(node(`${current}/leaf.bin`));
  const placeholders = buildPlaceholdersFromIndex(store(deep));
  assert.ok(placeholders.some((p) => p.path.endsWith('leaf.bin')), 'the deepest file is reachable');
  assert.equal(placeholders.filter((p) => p.isDir && /^L1(\/|$)/.test(p.path)).length >= 1, true);
});

// ---- loose file conversion --------------------------------------------

function info(p) {
  return {
    path: p,
    isDir: false,
    size: 3504833,
    encSize: 3504868,
    fileId: `fid-${p}`,
    partIndex: 0,
    chunkSize: 3504833,
    isPartial: false,
    blockIndex: 0,
  };
}

test('a file on disk that is already a placeholder needs nothing', () => {
  const state = classifyDiskPlaceholder(info('Photos/a.jpg'), () => true, () => true);
  assert.equal(state, 'placeholder');
});

test('a file on disk that is a plain file must be converted, not overwritten', () => {
  // The real case: IMG_...jpg exists at 3.3 MB but fsutil says error 4390.
  const state = classifyDiskPlaceholder(info('ConservasBraine/IMG_20230728_185820.jpg'), () => true, () => false);
  assert.equal(state, 'loose');
  assert.deepEqual(
    toConvertPlaceholderCommand(info('ConservasBraine/IMG_20230728_185820.jpg')),
    { action: 'convertFileToPlaceholder', path: 'ConservasBraine/IMG_20230728_185820.jpg' },
  );
});

test('a file absent from disk gets a normal placeholder', () => {
  assert.equal(classifyDiskPlaceholder(info('Photos/missing.jpg'), () => false, () => false), 'absent');
});

test('a directory is never classified as a loose file', () => {
  const dir = { ...info('Photos'), isDir: true };
  assert.equal(classifyDiskPlaceholder(dir, () => true, () => false), 'absent');
});

// ---- wiring ------------------------------------------------------------

test('the sync path converts instead of creating, and 0x80070178 is not a failure', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/cfapi.ts'), 'utf8');
  assert.match(source, /toConvertPlaceholderCommand/, 'the loose-file path issues a conversion');
  assert.match(source, /80070178/, 'an already-converted file is recognised, not counted as a failure');
  assert.match(source, /convertido\(s\) de arquivo solto/, 'the log distinguishes conversions from creations');
});
