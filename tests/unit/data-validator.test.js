'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny, utc } = require('../helpers');
const V = require('../../src/data/data-validator');

test('isMarketClosed detects weekend and daily 17:00-18:00 NY maintenance break', () => {
  assert.equal(V.isMarketClosed(ny('2026-12-19T12:00')), true); // Saturday
  assert.equal(V.isMarketClosed(ny('2026-12-18T17:05')), true); // Friday after close
  assert.equal(V.isMarketClosed(ny('2026-12-20T17:30')), true); // Sunday before open
  assert.equal(V.isMarketClosed(ny('2026-12-20T18:00')), false); // Sunday open
  assert.equal(V.isMarketClosed(ny('2026-12-16T17:30')), true); // Wed daily break
  assert.equal(V.isMarketClosed(ny('2026-12-16T18:00')), false); // Wed reopen
  assert.equal(V.isMarketClosed(ny('2026-12-16T09:00')), false); // NY AM
});

test('normalizeCandle handles TickFeed fields and spread_points', () => {
  const c = V.normalizeCandle({
    time: '2026-12-16T13:00:00Z',
    open: 2650.123,
    high: 2652.5,
    low: 2649.1,
    close: 2651.789,
    tick_volume: 420,
    spread_points: 25,
    complete: true,
  });
  assert.equal(c.open, 2650.12);
  assert.equal(c.close, 2651.79);
  assert.equal(c.spread, 0.25);
  assert.equal(c.volume, 420);
  assert.equal(c.complete, true);
});

test('cleanCandles removes invalid OHLC, misaligned, incomplete, and deduplicates (last wins)', () => {
  const t0 = utc('2026-12-16T13:00:00');
  const now = t0 + 4 * 300_000 + 10_000;
  const raw = [
    { time: t0, open: 100, high: 105, low: 99, close: 102, complete: true },
    { time: t0, open: 100, high: 106, low: 99, close: 103, complete: true }, // dup -> wins
    { time: t0 + 60_000, open: 100, high: 101, low: 99, close: 100, complete: true }, // misaligned
    { time: t0 + 300_000, open: 100, high: 95, low: 99, close: 100, complete: true }, // high < low
    { time: t0 + 2 * 300_000, open: 103, high: 104, low: 102, close: 103.5, complete: true },
    { time: t0 + 3 * 300_000, open: 103.5, high: 105, low: 103, close: 104, complete: false }, // incomplete flag
    { time: t0 + 3 * 300_000, open: 103.5, high: 105, low: 103, close: 104, complete: true }, // closed (> grace)
    { time: t0 + 4 * 300_000, open: 104, high: 105, low: 103, close: 104, complete: true }, // future/not yet closed
  ];
  const res = V.cleanCandles(raw, 'M5', { now, closeGraceSec: 5 });
  assert.deepEqual(res.candles.map((c) => c.time), [t0, t0 + 2 * 300_000, t0 + 3 * 300_000]);
  assert.equal(res.candles[0].close, 103);
  assert.equal(res.gaps.length, 1);
  assert.equal(res.gaps[0].missingBars, 1);
});

test('cleanCandles ignores expected daily break gap', () => {
  const before = ny('2026-12-16T16:55');
  const after = ny('2026-12-16T18:00');
  const raw = [
    { time: before, open: 100, high: 101, low: 99, close: 100, complete: true },
    { time: after, open: 100, high: 101, low: 99, close: 100, complete: true },
  ];
  const res = V.cleanCandles(raw, 'M5', { now: after + 600_000 });
  assert.equal(res.gaps.length, 0);
});

test('freshness reports FRESH, STALE, MARKET_CLOSED, and ignores closed weekend hours', () => {
  const friLast = [{ time: ny('2026-12-18T16:55'), open: 100, high: 101, low: 99, close: 100 }];
  assert.equal(V.freshness(friLast, 'M5', { now: ny('2026-12-19T10:00') }).status, 'MARKET_CLOSED');
  // 2 minutes into Sunday open -> only 2 min of open time elapsed -> FRESH
  assert.equal(V.freshness(friLast, 'M5', { now: ny('2026-12-20T18:02') }).status, 'FRESH');
  // 15 minutes into Sunday open without new M5 -> STALE
  assert.equal(V.freshness(friLast, 'M5', { now: ny('2026-12-20T18:15') }).status, 'STALE');
  // Normal open session
  const wed = [{ time: ny('2026-12-16T09:00'), open: 100, high: 101, low: 99, close: 100 }];
  assert.equal(V.freshness(wed, 'M5', { now: ny('2026-12-16T09:06') }).status, 'FRESH');
  assert.equal(V.freshness(wed, 'M5', { now: ny('2026-12-16T09:20') }).status, 'STALE');
  assert.equal(V.freshness([], 'M5').status, 'EMPTY');
});
