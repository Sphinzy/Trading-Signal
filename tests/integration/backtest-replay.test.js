'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBullishCEMScenario } = require('../fixtures/scenarios');
const { defaults } = require('../../src/config');
const { runReplay, runSplitBacktest } = require('../../backtesting/replay-engine');

test('backtest replay triggers the synthetic BUY signal and enforces zero look-ahead', () => {
  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const baseRun = runReplay({ candlesByTf, config: defaults, defaultSpread: 0.25, slippage: 0 });
  assert.equal(baseRun.signals.length, 1);
  const sig = baseRun.signals[0];
  assert.equal(sig.direction, 'BUY');
  assert.equal(sig.createdAt, asOfMs);

  // Append wild future candles AFTER asOfMs -> signal created at/before asOfMs must be byte-for-byte identical
  const futureM5 = [
    { time: asOfMs, open: 2349, high: 2350, low: 2341.0, close: 2348, volume: 300, spread: 0.25, complete: true },
    { time: asOfMs + 300_000, open: 2348, high: 2450, low: 2347, close: 2445, volume: 900, spread: 0.25, complete: true },
  ];
  const extended = { ...candlesByTf, M5: [...candlesByTf.M5, ...futureM5], M15: [], H4: candlesByTf.H4, D1: candlesByTf.D1 };
  const extRun = runReplay({ candlesByTf: extended, config: defaults, defaultSpread: 0.25, slippage: 0 });
  assert.equal(extRun.signals.length, 1);
  const s2 = extRun.signals[0];
  assert.equal(s2.fingerprint, sig.fingerprint);
  assert.equal(s2.entryRef, sig.entryRef);
  assert.equal(s2.sl, sig.sl);
  assert.equal(s2.tp1, sig.tp1);
  assert.equal(s2.tp2, sig.tp2);
  assert.equal(s2.tp3, sig.tp3);
  assert.equal(s2.score, sig.score);
  // And the appended candles should have triggered and completed the trade
  assert.equal(s2.status, 'COMPLETED');
  assert.ok(s2.realizedR > 2);

  // Split backtest returns IS/OOS structures
  const split = runSplitBacktest({ candlesByTf: extended, config: defaults, split: 0.7 });
  assert.ok(split.inSample && split.outOfSample);
  assert.equal(split.inSample.totalSignals + split.outOfSample.totalSignals, split.full.signals.length);
});
