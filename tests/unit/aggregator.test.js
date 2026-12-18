'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny, utc } = require('../helpers');
const { aggregate, bucketStart } = require('../../src/data/aggregator');

test('aggregate M5 -> M15 combines OHLC and volume accurately and drops incomplete tail', () => {
  const t0 = utc('2026-12-16T13:00:00');
  const m5 = [
    { time: t0, open: 10, high: 12, low: 9, close: 11, volume: 10, spread: 0.2 },
    { time: t0 + 300_000, open: 11, high: 15, low: 10, close: 14, volume: 20, spread: 0.3 },
    { time: t0 + 600_000, open: 14, high: 14.5, low: 8, close: 9, volume: 15, spread: 0.25 },
    { time: t0 + 900_000, open: 9, high: 10, low: 8.5, close: 9.5, volume: 5, spread: 0.2 },
  ];
  const m15 = aggregate(m5, 'M5', 'M15', { now: t0 + 1200_000 });
  assert.equal(m15.length, 1);
  assert.deepEqual(m15[0], {
    time: t0,
    open: 10,
    high: 15,
    low: 8,
    close: 9,
    volume: 45,
    spread: 0.3,
    complete: true,
  });
});

test('H4 and D1 buckets anchor to 17:00 New York rollover', () => {
  const t = ny('2026-12-16T19:30');
  assert.equal(bucketStart(t, 'D1', 17), ny('2026-12-16T17:00'));
  assert.equal(bucketStart(t, 'H4', 17), ny('2026-12-16T17:00'));
  const t2 = ny('2026-12-16T21:15');
  assert.equal(bucketStart(t2, 'H4', 17), ny('2026-12-16T21:00'));
});

test('D1 aggregation handles 23-hour DST spring-forward day', () => {
  // Sun 2026-03-08 17:00 EDT -> Mon 2026-03-09 17:00 EDT (24h); Sat 2026-03-07 17:00 EST -> Sun 2026-03-08 17:00 EDT (23h)
  const sat18 = ny('2026-03-07T18:00');
  const sun17 = ny('2026-03-08T17:00');
  const d1Before = aggregate([{ time: sat18, open: 1, high: 2, low: 1, close: 2 }], 'H1', 'D1', { now: sun17 - 1000 });
  assert.equal(d1Before.length, 0);
  const d1At = aggregate([{ time: sat18, open: 1, high: 2, low: 1, close: 2 }], 'H1', 'D1', { now: sun17 });
  assert.equal(d1At.length, 1);
});

test('aggregate rejects target <= source', () => {
  assert.throws(() => aggregate([], 'M15', 'M5'));
});
