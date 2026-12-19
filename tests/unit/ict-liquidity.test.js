'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { candles, mirror, ny } = require('../helpers');
const { defaults } = require('../../src/config');
const { detectSwings } = require('../../src/ict/swings');
const L = require('../../src/ict/liquidity');

test('detectEqualLevels groups swings within tolerance with no close beyond in between', () => {
  const rows = [
    [100, 101, 99, 100],
    [100, 110.0, 100, 102], // 1 high 110.0
    [102, 103, 98, 99],
    [99, 102, 98, 100],
    [100, 103, 99, 101],
    [101, 104, 100, 102],
    [102, 110.05, 101, 103], // 6 high 110.05 (diff 0.05 <= 0.1 * 1.0, 5 bars apart)
    [103, 104, 100, 101],
  ];
  const cs = candles(rows, 'M15');
  const atr = new Array(cs.length).fill(1.0);
  const sw = detectSwings(cs, { tf: 'M15', left: 1, right: 1, atr });
  const eq = L.detectEqualLevels(cs, sw, { tf: 'M15', atr, cfg: defaults.liquidity, source: 'M15_EQ' });
  assert.equal(eq.length, 1);
  assert.equal(eq[0].side, 'BSL');
  assert.equal(eq[0].price, 110.05);
});

test('evaluatePoolsAndSweeps distinguishes sweep (same-bar & 2-bar reclaim) from run/breakout', () => {
  const t0 = ny('2026-12-16T02:00');
  const basePool = {
    id: 'p1', side: 'SSL', rangeType: 'ERL', source: 'ASIAN', label: 'Asian Low',
    tf: 'SESSION', price: 100, formedAt: t0, originTime: t0 - 3600_000, weight: 2, state: 'UNTAPPED',
  };
  const atr = new Array(6).fill(5);

  // 1) Same-bar wick sweep
  const cSweep1 = candles([[102, 103, 98.5, 101]], 'M5', t0);
  let r = L.evaluatePoolsAndSweeps({ pools: [basePool], evalCandles: cSweep1, atr, config: defaults });
  assert.equal(r.pools[0].state, 'SWEPT');
  assert.equal(r.sweeps[0].extreme, 98.5);

  // 2) Two-bar reclaim sweep (bar 0 closes 99.5, small body not displacement; bar 1 sweeps 98 and closes 100.5)
  const cSweep2 = candles([
    [100.5, 101, 99, 99.5],
    [99.5, 101, 98, 100.5],
  ], 'M5', t0);
  r = L.evaluatePoolsAndSweeps({ pools: [basePool], evalCandles: cSweep2, atr, config: defaults });
  assert.equal(r.pools[0].state, 'SWEPT');
  assert.equal(r.sweeps[0].extreme, 98);
  assert.equal(r.sweeps[0].reclaimIndex, 1);

  // 3) Run: fails to reclaim within reclaimBars
  const cRun = candles([
    [100.5, 101, 99, 99.5],
    [99.5, 99.8, 97, 98.0],
  ], 'M5', t0);
  r = L.evaluatePoolsAndSweeps({ pools: [basePool], evalCandles: cRun, atr, config: defaults });
  assert.equal(r.pools[0].state, 'RUN');
  assert.equal(r.sweeps.length, 0);

  // 4) Run: immediate displacement close below (body 7 >= 1.2 * 5)
  const cDispRun = candles([
    [101, 101.2, 93.8, 94.0],
    [94, 102, 93.9, 101], // even if next bar jumps back, bar 0 was displacement run
  ], 'M5', t0);
  r = L.evaluatePoolsAndSweeps({ pools: [basePool], evalCandles: cDispRun, atr, config: defaults });
  assert.equal(r.pools[0].state, 'RUN');
  assert.equal(r.sweeps.length, 0);

  // 5) Mirror BSL sweep
  const bslPool = { ...basePool, side: 'BSL', price: 300 };
  r = L.evaluatePoolsAndSweeps({ pools: [bslPool], evalCandles: mirror(cSweep1, 200), atr, config: defaults });
  assert.equal(r.pools[0].state, 'SWEPT');
  assert.equal(r.sweeps[0].extreme, 301.5);
});

test('selectDrawOnLiquidity picks nearest untapped ERL and breaks ties by weight', () => {
  const pools = [
    { id: '1', side: 'BSL', rangeType: 'ERL', source: 'H4_SWING', price: 2410, weight: 3, state: 'UNTAPPED' },
    { id: '2', side: 'BSL', rangeType: 'ERL', source: 'PWH', price: 2412, weight: 5, state: 'UNTAPPED' },
    { id: '3', side: 'BSL', rangeType: 'ERL', source: 'PDH', price: 2405, weight: 4, state: 'SWEPT' },
    { id: '4', side: 'BSL', rangeType: 'ERL', source: 'H4_SWING', price: 2450, weight: 3, state: 'UNTAPPED' },
  ];
  // atrH4=10 -> tie=3 -> 2410 and 2412 tie, PWH (weight 5) wins; 2405 ignored (SWEPT)
  const dol = L.selectDrawOnLiquidity({ pools, direction: 'BULLISH', currentPrice: 2400, atrH4: 10, config: defaults });
  assert.equal(dol.pool.id, '2');

  const none = L.selectDrawOnLiquidity({ pools, direction: 'BEARISH', currentPrice: 2400, atrH4: 10, config: defaults });
  assert.equal(none, null);
});

test('evaluatePoolsAndSweeps marks old HTF pools tapped across H4/D1 even when M15 window is shorter', () => {
  const dec04 = Date.parse('2026-12-04T04:00:00Z');
  const dec10 = Date.parse('2026-12-10T04:00:00Z');
  const dec16 = Date.parse('2026-12-16T00:00:00Z');
  const dec18 = Date.parse('2026-12-18T00:00:00Z');

  const oldPool = {
    id: 'h4-old', side: 'BSL', rangeType: 'ERL', source: 'H4_SWING', label: 'H4 BSL',
    tf: 'H4', price: 3778, formedAt: dec04, originTime: dec04, weight: 3, state: 'UNTAPPED',
  };
  const h4 = [{ time: dec10, open: 3760, high: 3820, low: 3755, close: 3810, complete: true }];
  const m15 = [{ time: dec16, open: 3650, high: 3660, low: 3640, close: 3655, complete: true }];
  const m5 = [{ time: dec18, open: 3655, high: 3658, low: 3650, close: 3652, complete: true }];

  const res = L.evaluatePoolsAndSweeps({
    pools: [oldPool],
    evalCandles: m5,
    htfCandlesByTf: { D1: [], H4: h4, M15: m15 },
    config: defaults,
  });
  assert.equal(res.pools[0].state, 'RUN');
});

test('buildLiquidityPools skips UTC Sunday stub candle for Monday PDH/PDL and PWH/PWL', () => {
  const monMorning = ny('2026-12-14T03:00'); // Monday London KZ
  const d1 = [
    { time: Date.parse('2026-12-11T00:00:00Z'), open: 3666, high: 3740, low: 3641, close: 3730, complete: true }, // Fri
    { time: Date.parse('2026-12-13T00:00:00Z'), open: 3732, high: 3735, low: 3728, close: 3733, complete: true }, // Sun stub
  ];
  const pools = L.buildLiquidityPools({
    candlesByTf: { D1: d1, H4: [], M15: [], M5: [] },
    swingsByTf: {},
    atrsByTf: {},
    pdArraysByTf: {},
    dealingRangeH4: { valid: false },
    asOfMs: monMorning,
    config: defaults,
  });
  const pdh = pools.find((p) => p.source === 'PDH');
  const pdl = pools.find((p) => p.source === 'PDL');
  assert.equal(pdh.price, 3740);
  assert.equal(pdl.price, 3641);
});
