'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { candles, mirror } = require('../helpers');
const { atrSeries } = require('../../src/utils/math');
const { detectSwings, filterConfirmed } = require('../../src/ict/swings');
const { analyzeStructure } = require('../../src/ict/market-structure');

test('detectSwings enforces strict confirmation delay (no look-ahead) and labels HH/LH/HL/LL', () => {
  const cs = candles([
    [100, 102, 99, 101], // 0
    [101, 105, 100, 104], // 1
    [104, 110, 103, 109], // 2 -> SH (110) confirmed at bar 4
    [109, 108, 104, 105], // 3
    [105, 106, 100, 101], // 4 -> confirms bar 2
    [101, 102, 95, 96],   // 5 -> SL (95) confirmed at bar 7
    [96, 100, 96, 99],    // 6
    [99, 104, 98, 103],   // 7 -> confirms bar 5
    [103, 115, 102, 114], // 8 -> HH (115) confirmed at bar 10
    [114, 112, 107, 108], // 9
    [108, 109, 105, 106], // 10
  ], 'M5');

  const partial = detectSwings(cs.slice(0, 4), { tf: 'M5', left: 2, right: 2 });
  assert.equal(partial.length, 0, 'bar 2 must not be visible before bar 4 closes');

  const full = detectSwings(cs, { tf: 'M5', left: 2, right: 2 });
  const highs = full.filter((s) => s.type === 'HIGH');
  const lows = full.filter((s) => s.type === 'LOW');
  assert.equal(highs.length, 2);
  assert.equal(highs[0].index, 2);
  assert.equal(highs[0].confirmedIndex, 4);
  assert.equal(highs[0].label, 'SH');
  assert.equal(highs[1].label, 'HH');
  assert.equal(lows[0].index, 5);
  assert.equal(lows[0].price, 95);

  const beforeConfirm = filterConfirmed(full, cs[4].time + 1000);
  assert.equal(beforeConfirm.length, 0);
  const atConfirm = filterConfirmed(full, cs[4].time + 300_000);
  assert.equal(atConfirm.length, 1);
});

test('analyzeStructure distinguishes close-based BOS/CHoCH from wick-only breaks (bullish & bearish)', () => {
  const bullRows = [
    [100, 101, 99, 100],   // 0
    [100, 103, 100, 102],  // 1
    [102, 110, 102, 108],  // 2 SH=110 (conf 4)
    [108, 107, 103, 104],  // 3
    [104, 105, 98, 99],    // 4 SL=98 (conf 6)
    [99, 103, 99, 102],    // 5
    [102, 112, 102, 109],  // 6 WICK ONLY above 110 (close 109 <= 110) -> must NOT trigger BOS
    [109, 115, 108, 114],  // 7 CLOSE above 110 -> BULLISH BOS, protectedLow=98
    [114, 118, 113, 116],  // 8
    [116, 116, 97, 99],    // 9 WICK below 98 (close 99) -> must NOT trigger CHoCH
    [99, 100, 95, 96],     // 10 CLOSE below 98 -> BEARISH CHoCH
  ];
  const cs = candles(bullRows, 'M5');
  const atr = atrSeries(cs, 5);
  const swings = detectSwings(cs, { tf: 'M5', left: 2, right: 2, atr, minSwingATR: 0.5 });
  const st = analyzeStructure(cs, { tf: 'M5', swings, atr });

  assert.equal(st.events.length, 2);
  assert.equal(st.events[0].type, 'BOS');
  assert.equal(st.events[0].direction, 'BULLISH');
  assert.equal(st.events[0].breakIndex, 7);
  assert.equal(st.events[1].type, 'CHoCH');
  assert.equal(st.events[1].direction, 'BEARISH');
  assert.equal(st.events[1].breakIndex, 10);
  assert.equal(st.state, 'BEARISH');
  assert.ok(st.wickBreaks.some((w) => w.candleIndex === 6));

  // Mirror for bearish
  const mcs = mirror(cs, 200);
  const msw = detectSwings(mcs, { tf: 'M5', left: 2, right: 2, atr, minSwingATR: 0.5 });
  const mst = analyzeStructure(mcs, { tf: 'M5', swings: msw, atr });
  assert.equal(mst.events[0].direction, 'BEARISH');
  assert.equal(mst.events[1].type, 'CHoCH');
  assert.equal(mst.events[1].direction, 'BULLISH');
  assert.equal(mst.state, 'BULLISH');
});

test('analyzeStructure detects bullish and bearish CISD', () => {
  const cs = candles([
    [105, 106, 102, 103], // down 1 (open 105)
    [103, 104, 100, 101], // down 2
    [101, 104, 100, 103], // up, close 103 < 105 (not yet)
    [103, 107, 102, 106], // close 106 > 105 -> BULLISH CISD
  ], 'M5');
  const st = analyzeStructure(cs, { tf: 'M5', swings: [], cisdMinBars: 2 });
  assert.equal(st.cisdEvents.length, 1);
  assert.equal(st.cisdEvents[0].direction, 'BULLISH');
  assert.equal(st.cisdEvents[0].level, 105);
  assert.equal(st.cisdEvents[0].breakIndex, 3);

  const mst = analyzeStructure(mirror(cs, 200), { tf: 'M5', swings: [], cisdMinBars: 2 });
  assert.equal(mst.cisdEvents.length, 1);
  assert.equal(mst.cisdEvents[0].direction, 'BEARISH');
});
