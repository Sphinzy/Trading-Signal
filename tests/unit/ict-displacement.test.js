'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { candles, mirror } = require('../helpers');
const { detectDisplacement } = require('../../src/ict/displacement');
const { detectFVGs } = require('../../src/ict/pd-arrays');
const { defaults } = require('../../src/config');

test('detectDisplacement accepts strong single candle with FVG and rejects weak crawl', () => {
  // ATR is kept ~1 via 14 quiet bars before impulse
  const quiet = Array.from({ length: 14 }, (_, i) => [100 + i * 0.05, 100.5 + i * 0.05, 99.5 + i * 0.05, 100.1 + i * 0.05]);
  const impulse = [
    ...quiet,
    [100.5, 101.0, 100.2, 100.8], // 14 c1 (high 101)
    [100.8, 105.0, 100.7, 104.8], // 15 c2 big displacement (body 4.0, range 4.3, close near high)
    [104.8, 106.0, 104.0, 105.5], // 16 c3 (low 104 > 101 -> FVG)
  ];
  const cs = candles(impulse, 'M5');
  const atr = new Array(cs.length).fill(1.0);
  const fvgs = detectFVGs(cs, { tf: 'M5', atr, cfg: defaults.pdArrays });
  const d = detectDisplacement(cs, { startIndex: 14, endIndex: 16, direction: 'BULLISH', atr, fvgs, config: defaults });
  assert.equal(d.valid, true);
  assert.equal(d.hasFvg, true);
  assert.ok(d.strength >= 4);

  // Without FVG when requireFvg = true -> invalid
  const noFvg = detectDisplacement(cs, { startIndex: 14, endIndex: 15, direction: 'BULLISH', atr, fvgs, config: defaults });
  assert.equal(noFvg.valid, false);
  assert.equal(noFvg.hasFvg, false);

  // Weak slow candles (body < 1.2 ATR, seq net < 2 ATR) -> invalid
  const weak = candles([
    ...quiet,
    [100, 100.5, 99.8, 100.4],
    [100.4, 100.9, 100.2, 100.8],
    [100.8, 101.3, 100.6, 101.2],
  ], 'M5');
  const dw = detectDisplacement(weak, {
    startIndex: 14, endIndex: 16, direction: 'BULLISH', atr, fvgs: [],
    config: { ...defaults, displacement: { ...defaults.displacement, requireFvg: false } },
  });
  assert.equal(dw.valid, false);

  // Mirror bearish displacement
  const mcs = mirror(cs, 200);
  const mfvgs = detectFVGs(mcs, { tf: 'M5', atr, cfg: defaults.pdArrays });
  const md = detectDisplacement(mcs, { startIndex: 14, endIndex: 16, direction: 'BEARISH', atr, fvgs: mfvgs, config: defaults });
  assert.equal(md.valid, true);
});
