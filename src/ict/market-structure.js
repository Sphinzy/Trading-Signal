'use strict';

const { closeTime } = require('../utils/time');
const { isBull, isBear, atrAt } = require('../utils/math');
const { detectDisplacement } = require('./displacement');

function lowestBetween(candles, from, to) {
  let best = null;
  const lo = Math.max(0, from);
  const hi = Math.min(candles.length - 1, to);
  for (let i = lo; i <= hi; i++) {
    if (!best || candles[i].low < best.price) {
      best = { price: candles[i].low, index: i, time: candles[i].time };
    }
  }
  return best;
}

function highestBetween(candles, from, to) {
  let best = null;
  const lo = Math.max(0, from);
  const hi = Math.min(candles.length - 1, to);
  for (let i = lo; i <= hi; i++) {
    if (!best || candles[i].high > best.price) {
      best = { price: candles[i].high, index: i, time: candles[i].time };
    }
  }
  return best;
}

/**
 * Deterministic close-based market structure state machine (no look-ahead).
 *
 * - States: UNDEFINED | BULLISH | BEARISH.
 * - Swings enter the state machine only at `confirmedIndex`.
 * - BOS (continuation) and CHoCH (reversal) require a candle CLOSE beyond the level.
 * - Wick-only breaks are logged in `wickBreaks` and never flip structure.
 * - Also records CISD (Change in State of Delivery) events.
 */
function analyzeStructure(candles, { tf, swings = [], atr = [], breakBufferATR = 0, cisdMinBars = 2 } = {}) {
  let state = 'UNDEFINED';
  let protectedLow = null;
  let protectedHigh = null;
  let lastBos = null;
  let lastChoch = null;

  const events = [];
  const wickBreaks = [];
  const cisdEvents = [];
  const brokenHighs = new Set();
  const brokenLows = new Set();
  const recordedWicks = new Set();

  let latestHigh = null;
  let latestLow = null;
  let swingPtr = 0;

  // CISD tracking
  let activeDownRun = null; // { startIndex, startTime, open, length }
  let activeUpRun = null;
  let pendingDownRun = null;
  let pendingUpRun = null;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const cClose = closeTime(c.time, tf);

    while (swingPtr < swings.length && swings[swingPtr].confirmedIndex <= i) {
      const sw = swings[swingPtr++];
      if (sw.type === 'HIGH') latestHigh = sw;
      else latestLow = sw;
    }

    const buf = breakBufferATR * atrAt(atr, i, candles);

    // Record wick-only breaks (never treated as structural breaks)
    if (latestHigh && !brokenHighs.has(latestHigh.index) && c.high > latestHigh.price + buf && c.close <= latestHigh.price + buf) {
      const key = `H-${latestHigh.index}-${i}`;
      if (!recordedWicks.has(key)) {
        recordedWicks.add(key);
        wickBreaks.push({
          type: 'WICK_BREAK',
          direction: 'BULLISH',
          tf,
          level: latestHigh.price,
          swingTime: latestHigh.time,
          swingIndex: latestHigh.index,
          candleTime: c.time,
          candleIndex: i,
          extreme: c.high,
          closePrice: c.close,
        });
      }
    }
    if (latestLow && !brokenLows.has(latestLow.index) && c.low < latestLow.price - buf && c.close >= latestLow.price - buf) {
      const key = `L-${latestLow.index}-${i}`;
      if (!recordedWicks.has(key)) {
        recordedWicks.add(key);
        wickBreaks.push({
          type: 'WICK_BREAK',
          direction: 'BEARISH',
          tf,
          level: latestLow.price,
          swingTime: latestLow.time,
          swingIndex: latestLow.index,
          candleTime: c.time,
          candleIndex: i,
          extreme: c.low,
          closePrice: c.close,
        });
      }
    }

    // Structural transitions (strictly close-based)
    if (state === 'UNDEFINED') {
      if (latestHigh && !brokenHighs.has(latestHigh.index) && c.close > latestHigh.price + buf) {
        brokenHighs.add(latestHigh.index);
        state = 'BULLISH';
        protectedLow = lowestBetween(candles, latestHigh.index, i) || lowestBetween(candles, 0, i);
        if (latestLow && latestLow.price < protectedLow.price) {
          protectedLow = { price: latestLow.price, index: latestLow.index, time: latestLow.time };
        }
        const ev = {
          type: 'BOS',
          direction: 'BULLISH',
          tf,
          level: latestHigh.price,
          swingTime: latestHigh.time,
          swingIndex: latestHigh.index,
          breakTime: c.time,
          breakCloseTime: cClose,
          breakIndex: i,
          closePrice: c.close,
          protectedLevel: protectedLow,
          legStartIndex: protectedLow.index,
        };
        events.push(ev);
        lastBos = ev;
      } else if (latestLow && !brokenLows.has(latestLow.index) && c.close < latestLow.price - buf) {
        brokenLows.add(latestLow.index);
        state = 'BEARISH';
        protectedHigh = highestBetween(candles, latestLow.index, i) || highestBetween(candles, 0, i);
        if (latestHigh && latestHigh.price > protectedHigh.price) {
          protectedHigh = { price: latestHigh.price, index: latestHigh.index, time: latestHigh.time };
        }
        const ev = {
          type: 'BOS',
          direction: 'BEARISH',
          tf,
          level: latestLow.price,
          swingTime: latestLow.time,
          swingIndex: latestLow.index,
          breakTime: c.time,
          breakCloseTime: cClose,
          breakIndex: i,
          closePrice: c.close,
          protectedLevel: protectedHigh,
          legStartIndex: protectedHigh.index,
        };
        events.push(ev);
        lastBos = ev;
      }
    } else if (state === 'BULLISH') {
      if (protectedLow && c.close < protectedLow.price - buf) {
        const broken = protectedLow;
        state = 'BEARISH';
        protectedHigh = highestBetween(candles, broken.index, i);
        protectedLow = null;
        if (latestLow && c.close < latestLow.price - buf) brokenLows.add(latestLow.index);
        const ev = {
          type: 'CHoCH',
          direction: 'BEARISH',
          tf,
          level: broken.price,
          swingTime: broken.time,
          swingIndex: broken.index,
          breakTime: c.time,
          breakCloseTime: cClose,
          breakIndex: i,
          closePrice: c.close,
          protectedLevel: protectedHigh,
          legStartIndex: protectedHigh.index,
        };
        events.push(ev);
        lastChoch = ev;
      } else if (latestHigh && !brokenHighs.has(latestHigh.index) && c.close > latestHigh.price + buf) {
        brokenHighs.add(latestHigh.index);
        protectedLow = lowestBetween(candles, latestHigh.index, i);
        const ev = {
          type: 'BOS',
          direction: 'BULLISH',
          tf,
          level: latestHigh.price,
          swingTime: latestHigh.time,
          swingIndex: latestHigh.index,
          breakTime: c.time,
          breakCloseTime: cClose,
          breakIndex: i,
          closePrice: c.close,
          protectedLevel: protectedLow,
          legStartIndex: protectedLow.index,
        };
        events.push(ev);
        lastBos = ev;
      }
    } else if (state === 'BEARISH') {
      if (protectedHigh && c.close > protectedHigh.price + buf) {
        const broken = protectedHigh;
        state = 'BULLISH';
        protectedLow = lowestBetween(candles, broken.index, i);
        protectedHigh = null;
        if (latestHigh && c.close > latestHigh.price + buf) brokenHighs.add(latestHigh.index);
        const ev = {
          type: 'CHoCH',
          direction: 'BULLISH',
          tf,
          level: broken.price,
          swingTime: broken.time,
          swingIndex: broken.index,
          breakTime: c.time,
          breakCloseTime: cClose,
          breakIndex: i,
          closePrice: c.close,
          protectedLevel: protectedLow,
          legStartIndex: protectedLow.index,
        };
        events.push(ev);
        lastChoch = ev;
      } else if (latestLow && !brokenLows.has(latestLow.index) && c.close < latestLow.price - buf) {
        brokenLows.add(latestLow.index);
        protectedHigh = highestBetween(candles, latestLow.index, i);
        const ev = {
          type: 'BOS',
          direction: 'BEARISH',
          tf,
          level: latestLow.price,
          swingTime: latestLow.time,
          swingIndex: latestLow.index,
          breakTime: c.time,
          breakCloseTime: cClose,
          breakIndex: i,
          closePrice: c.close,
          protectedLevel: protectedHigh,
          legStartIndex: protectedHigh.index,
        };
        events.push(ev);
        lastBos = ev;
      }
    }

    // CISD tracking
    if (isBear(c)) {
      if (!activeDownRun) activeDownRun = { startIndex: i, startTime: c.time, open: c.open, length: 1 };
      else activeDownRun.length += 1;
      if (activeDownRun.length >= cisdMinBars) pendingDownRun = { ...activeDownRun };
      activeUpRun = null;
      if (pendingUpRun && c.close < pendingUpRun.open) {
        cisdEvents.push({
          type: 'CISD',
          direction: 'BEARISH',
          tf,
          level: pendingUpRun.open,
          runStartIndex: pendingUpRun.startIndex,
          runStartTime: pendingUpRun.startTime,
          runLength: pendingUpRun.length,
          breakIndex: i,
          breakTime: c.time,
          breakCloseTime: cClose,
          closePrice: c.close,
        });
        pendingUpRun = null;
      }
    } else if (isBull(c)) {
      if (!activeUpRun) activeUpRun = { startIndex: i, startTime: c.time, open: c.open, length: 1 };
      else activeUpRun.length += 1;
      if (activeUpRun.length >= cisdMinBars) pendingUpRun = { ...activeUpRun };
      activeDownRun = null;
      if (pendingDownRun && c.close > pendingDownRun.open) {
        cisdEvents.push({
          type: 'CISD',
          direction: 'BULLISH',
          tf,
          level: pendingDownRun.open,
          runStartIndex: pendingDownRun.startIndex,
          runStartTime: pendingDownRun.startTime,
          runLength: pendingDownRun.length,
          breakIndex: i,
          breakTime: c.time,
          breakCloseTime: cClose,
          closePrice: c.close,
        });
        pendingDownRun = null;
      }
    } else {
      activeDownRun = null;
      activeUpRun = null;
    }
  }

  return {
    tf,
    state,
    protectedLow,
    protectedHigh,
    lastBos,
    lastChoch,
    events,
    wickBreaks,
    cisdEvents,
  };
}

/**
 * LTF MSS after a liquidity sweep (spec §2.3):
 *   Bullish: first candle closing above the most recent confirmed swing high that
 *   formed BEFORE the sweep penetration candle, within `maxBars` of `reclaimIndex`,
 *   whose leg from `extremeIndex` to the break candle qualifies as displacement.
 *   Bearish: mirror image.
 *
 * Also aborts if a candle closes beyond the sweep extreme before MSS fires.
 */
function findPostSweepMSS(candles, { swings, sweep, direction, tf, atr, fvgs, config, maxBars = 12 }) {
  const targetType = direction === 'BULLISH' ? 'HIGH' : 'LOW';
  const refSwing = [...swings]
    .reverse()
    .find((s) => s.type === targetType && s.index < sweep.penetrationIndex && s.confirmedIndex <= sweep.reclaimIndex + maxBars);

  if (!refSwing) return { found: false, reason: 'NO_PRESWEEP_SWING' };

  const lastCheck = Math.min(candles.length - 1, sweep.reclaimIndex + maxBars);
  let chochWithoutDisplacement = false;

  for (let i = sweep.reclaimIndex; i <= lastCheck; i++) {
    const c = candles[i];
    const buf = (config.structure?.breakBufferATR || 0) * atrAt(atr, i, candles);

    // If sweep extreme is broken by a close before MSS, the sweep failed
    if (i > sweep.reclaimIndex) {
      if (direction === 'BULLISH' && c.close < sweep.extreme) {
        return { found: false, reason: 'SWEEP_EXTREME_BROKEN' };
      }
      if (direction === 'BEARISH' && c.close > sweep.extreme) {
        return { found: false, reason: 'SWEEP_EXTREME_BROKEN' };
      }
    }

    if (refSwing.confirmedIndex > i) continue;

    const broke = direction === 'BULLISH' ? c.close > refSwing.price + buf : c.close < refSwing.price - buf;
    if (!broke) continue;

    const disp = detectDisplacement(candles, {
      startIndex: sweep.extremeIndex,
      endIndex: i,
      direction,
      atr,
      fvgs,
      config,
    });
    if (disp.valid) {
      return {
        found: true,
        type: 'MSS',
        direction,
        tf,
        level: refSwing.price,
        swingTime: refSwing.time,
        swingIndex: refSwing.index,
        breakIndex: i,
        breakTime: c.time,
        breakCloseTime: closeTime(c.time, tf),
        closePrice: c.close,
        legStartIndex: sweep.extremeIndex,
        displacement: disp,
      };
    }
    chochWithoutDisplacement = true;
  }

  return { found: false, reason: chochWithoutDisplacement ? 'CHOCH_NO_DISPLACEMENT' : 'NO_MSS_WITHIN_WINDOW' };
}

module.exports = { analyzeStructure, findPostSweepMSS, lowestBetween, highestBetween };
