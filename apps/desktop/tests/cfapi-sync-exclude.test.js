'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isExcludedPath } = require('../src/cfapi/sync-exclude');

test('isExcludedPath filters OS and temp files', () => {
  assert.equal(isExcludedPath('desktop.ini'), true);
  assert.equal(isExcludedPath('sub/folder/DESKTOP.INI'), true);
  assert.equal(isExcludedPath('Thumbs.db'), true);
  assert.equal(isExcludedPath('photos\\thumbs.db'), true);
  assert.equal(isExcludedPath('.DS_Store'), true);
  assert.equal(isExcludedPath('~$document.docx'), true);
  assert.equal(isExcludedPath('docs/~$report.xlsx'), true);
  assert.equal(isExcludedPath('file.tmp'), true);
  assert.equal(isExcludedPath('nested/file.TMP'), true);
  assert.equal(isExcludedPath('download.part'), true);
  assert.equal(isExcludedPath('download.crdownload'), true);
  assert.equal(isExcludedPath('.sync_journal.db'), true);
  assert.equal(isExcludedPath('.sync_journal.db-wal'), true);
  assert.equal(isExcludedPath('sub/.sync_state.db.tmp'), true);
});

test('isExcludedPath allows normal files and folders', () => {
  assert.equal(isExcludedPath('readme.txt'), false);
  assert.equal(isExcludedPath('docs/report.docx'), false);
  assert.equal(isExcludedPath('photos/thumb.jpg'), false);
  assert.equal(isExcludedPath('archive/part1.zip'), false);
  assert.equal(isExcludedPath('tmp/notes.md'), false);
  assert.equal(isExcludedPath(''), false);
});
