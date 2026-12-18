'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { candles } = require('../helpers');
const M = require('../../src/utils/math');

test('Wilder ATR has no look-ahead and matches manual computation', () => {
  const cs = candles([
    [10, 11, 9, 10],
    [10, 12, 10, 11],
    [11, 11.5, 10.5, 11],
  ]);
  const atr = M.atrSeries(cs, 2);
  assert.ok(Number.isNaN(atr[0]));
  assert.equal(atr[1], (2 + 2) / 2);
  assert.equal(atr[2], (2 * 1 + 1) / 2);
  // appending a future candle must not change earlier values
  const atr2 = M.atrSeries([...cs, ...candles([[11, 20, 5, 6]])], 2);
  assert.equal(atr2[2], atr[2]);
});

test('binary search helpers', () => {
  const a = [1, 3, 5, 7];
  assert.equal(M.lastIndexLE(a, 5), 2);
  assert.equal(M.lastIndexLE(a, 0), -1);
  assert.equal(M.firstIndexGE(a, 4), 2);
  assert.equal(M.firstIndexGE(a, 9), 4);
});

test('overlap of zones', () => {
  assert.deepEqual(M.overlap({ top: 10, bottom: 5 }, { top: 8, bottom: 6 }), { top: 8, bottom: 6 });
  assert.equal(M.overlap({ top: 10, bottom: 5 }, { top: 4, bottom: 1 }), null);
});
