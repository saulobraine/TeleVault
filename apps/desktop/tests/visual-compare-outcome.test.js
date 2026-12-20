'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parityOutcome } = require('../scripts/visual-compare');

test('visual parity with no measured regions is not applicable, never passed', () => {
  assert.equal(parityOutcome(0, 0), 'not-applicable');
});

test('visual parity with measured regions and no failures passes', () => {
  assert.equal(parityOutcome(14, 0), 'passed');
});

test('visual parity with any failed region fails', () => {
  assert.equal(parityOutcome(14, 1), 'failed');
});
