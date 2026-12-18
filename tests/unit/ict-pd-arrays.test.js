'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { candles, mirror } = require('../helpers');
const { defaults } = require('../../src/config');
const { detectSwings } = require('../../src/ict/swings');
const PD = require('../../src/ict/pd-arrays');

test('FVG lifecycle: FRESH -> MITIGATED -> INVALIDATED, and flips to IFVG', () => {
  const cs = candles([
    [100, 101, 99, 100.5], // 0 c1 high=101
    [100.5, 106, 100, 105], // 1 c2
    [105, 107, 104, 106],  // 2 c3 low=104 -> bullish FVG [101, 104]
  ], 'M5');
  const atr = new Array(10).fill(1);
  let fvgs = PD.detectFVGs(cs, { tf: 'M5', atr, cfg: defaults.pdArrays });
  assert.equal(fvgs.length, 1);
  assert.equal(fvgs[0].state, 'FRESH');
  assert.equal(fvgs[0].bottom, 101);
  assert.equal(fvgs[0].top, 104);

  // Wick into midpoint (102.5) -> MITIGATED, fillPct = 0.5
  const cs2 = candles([
    [100, 101, 99, 100.5],
    [100.5, 106, 100, 105],
    [105, 107, 104, 106],
    [106, 106.5, 102.5, 105],
  ], 'M5');
  fvgs = PD.detectFVGs(cs2, { tf: 'M5', atr, cfg: defaults.pdArrays });
  assert.equal(fvgs[0].state, 'MITIGATED');
  assert.equal(fvgs[0].fillPct, 0.5);

  // Close below 101 -> INVALIDATED and produces bearish IFVG
  const cs3 = candles([
    [100, 101, 99, 100.5],
    [100.5, 106, 100, 105],
    [105, 107, 104, 106],
    [106, 106, 99, 100],
  ], 'M5');
  fvgs = PD.detectFVGs(cs3, { tf: 'M5', atr, cfg: defaults.pdArrays });
  assert.equal(fvgs[0].state, 'INVALIDATED');
  const ifvgs = PD.detectIFVGs(fvgs, cs3, { tf: 'M5' });
  assert.equal(ifvgs.length, 1);
  assert.equal(ifvgs[0].direction, 'BEARISH');
  assert.equal(ifvgs[0].state, 'FRESH');
});

test('BPR detects overlapping opposite FVGs and takes direction of the later FVG', () => {
  const cs = candles([
    [110, 111, 108, 109], // 0 low=108
    [109, 109, 100, 101], // 1 down impulse
    [101, 103, 100, 102], // 2 high=103 -> bearish FVG [103, 108]
    [102, 112, 102, 111], // 3 up impulse
    [111, 113, 106, 112], // 4 low=106 -> bullish FVG [103, 106]
  ], 'M5');
  const atr = new Array(10).fill(1);
  const fvgs = PD.detectFVGs(cs, { tf: 'M5', atr, cfg: defaults.pdArrays });
  const bprs = PD.detectBPRs(fvgs, cs, { tf: 'M5', cfg: defaults.pdArrays });
  assert.equal(bprs.length, 1);
  assert.equal(bprs[0].direction, 'BULLISH');
  assert.equal(bprs[0].bottom, 103);
  assert.equal(bprs[0].top, 106);
});

test('Order Block captures merged opposite-close run (body vs wicks)', () => {
  const cs = candles([
    [104, 105, 103, 104.5], // 0 up
    [104, 106, 101, 102],   // 1 down
    [102, 103, 98, 100],    // 2 down (lowest wick 98, body 100..102)
    [100, 107, 100, 106],   // 3 up impulse
    [106, 112, 105, 111],   // 4 up break
  ], 'M5');
  const obBody = PD.detectOrderBlockForLeg(cs, {
    tf: 'M5', legStartIndex: 2, breakIndex: 4, direction: 'BULLISH', cfg: { obUseWicks: false },
  });
  assert.equal(obBody.top, 104);
  assert.equal(obBody.bottom, 100);
  const obWick = PD.detectOrderBlockForLeg(cs, {
    tf: 'M5', legStartIndex: 2, breakIndex: 4, direction: 'BULLISH', cfg: { obUseWicks: true },
  });
  assert.equal(obWick.top, 106);
  assert.equal(obWick.bottom, 98);
});

test('Breaker Block vs Mitigation Block (sweep L2<L1 vs failure swing L2>L1)', () => {
  // L1(1)=95 -> H(3)=105 -> L2(5)=90 (<95) -> break above 105 at bar 7
  const bbCs = candles([
    [100, 101, 98, 99],
    [99, 100, 95, 96],    // 1 L1=95
    [96, 102, 96, 101],
    [101, 105, 100, 104], // 3 H=105 (up-close)
    [104, 104, 96, 97],
    [97, 98, 90, 92],     // 5 L2=90 < 95
    [92, 103, 92, 102],
    [102, 110, 101, 109], // 7 close > 105
  ], 'M5');
  const sw = detectSwings(bbCs, { tf: 'M5', left: 1, right: 1 });
  const res = PD.detectBreakersAndMitigation(bbCs, { tf: 'M5', swings: sw, cfg: defaults.pdArrays });
  assert.equal(res.bb.length, 1);
  assert.equal(res.bb[0].direction, 'BULLISH');
  assert.equal(res.mb.length, 0);

  // Failure swing: L2(5)=97 > 95 -> MB
  const mbCs = candles([
    [100, 101, 98, 99],
    [99, 100, 95, 96],
    [96, 102, 96, 101],
    [101, 105, 100, 104],
    [104, 104, 99, 100],
    [100, 101, 97, 99],   // 5 L2=97 > 95
    [99, 103, 98, 102],
    [102, 110, 101, 109],
  ], 'M5');
  const msw = detectSwings(mbCs, { tf: 'M5', left: 1, right: 1 });
  const mres = PD.detectBreakersAndMitigation(mbCs, { tf: 'M5', swings: msw, cfg: defaults.pdArrays });
  assert.equal(mres.mb.length, 1);
  assert.equal(mres.bb.length, 0);
});

test('Rejection Block and Liquidity Void (bullish & bearish)', () => {
  const cs = candles([
    [102, 103, 101, 102],
    [101, 102, 96, 101.5], // lower wick 5, range 6 (83% >= 50%)
    [101.5, 104, 101.5, 103.8],
    [103.8, 107, 103.7, 106.8],
    [106.8, 110, 106.7, 109.9],
  ], 'M5');
  const atr = new Array(5).fill(1);
  const sw = detectSwings(cs, { tf: 'M5', left: 1, right: 1 });
  const rbs = PD.detectRejectionBlocks(cs, { tf: 'M5', swings: sw, cfg: defaults.pdArrays });
  assert.equal(rbs.length, 1);
  assert.equal(rbs[0].bottom, 96);
  assert.equal(rbs[0].top, 101);

  const lvs = PD.detectLiquidityVoids(cs, { tf: 'M5', atr, cfg: defaults.pdArrays });
  assert.equal(lvs.length, 1);
  assert.equal(lvs[0].entryEligible, false);

  const mlvs = PD.detectLiquidityVoids(mirror(cs, 200), { tf: 'M5', atr, cfg: defaults.pdArrays });
  assert.equal(mlvs.length, 1);
  assert.equal(mlvs[0].direction, 'BEARISH');
});
