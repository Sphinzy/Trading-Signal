'use strict';

const { closeTime } = require('../utils/time');
const { atrAt } = require('../utils/math');

/**
 * Fractal swing high / swing low detection with strict confirmation delay (no look-ahead).
 *
 * A swing high at bar i requires:
 *   high[i] >  max(high[i - left .. i - 1])
 *   high[i] >= max(high[i + 1 .. i + right])
 * Swing low is the mirror image.
 *
 * The swing is ONLY confirmed when candle `i + right` closes (`confirmedAt`).
 *
 * @param {object[]} candles completed candles, sorted ascending
 * @param {{tf: string, left?: number, right?: number, atr?: number[], minSwingATR?: number}} opts
 */
function detectSwings(candles, { tf, left = 2, right = 2, atr = [], minSwingATR = 1.0 } = {}) {
  const swings = [];
  if (candles.length < left + right + 1) return swings;

  let prevHigh = null;
  let prevLow = null;
  let prevOpposite = null;

  for (let i = left; i <= candles.length - 1 - right; i++) {
    const c = candles[i];
    let isHigh = true;
    let isLow = true;

    for (let k = i - left; k < i; k++) {
      if (candles[k].high >= c.high) isHigh = false;
      if (candles[k].low <= c.low) isLow = false;
    }
    for (let k = i + 1; k <= i + right; k++) {
      if (candles[k].high > c.high) isHigh = false;
      if (candles[k].low < c.low) isLow = false;
    }

    const confirmedIndex = i + right;
    const confirmedAt = closeTime(candles[confirmedIndex].time, tf);
    const localAtr = atrAt(atr, i, candles);

    if (isHigh) {
      const refPrice = prevOpposite && prevOpposite.type === 'LOW' ? prevOpposite.price : candles[0].low;
      const amplitude = Math.abs(c.high - refPrice);
      const label = !prevHigh ? 'SH' : c.high > prevHigh.price ? 'HH' : c.high < prevHigh.price ? 'LH' : 'EH';
      const sw = {
        id: `${tf}-SH-${c.time}`,
        type: 'HIGH',
        tf,
        index: i,
        time: c.time,
        price: c.high,
        confirmedIndex,
        confirmedAt,
        amplitude,
        significant: amplitude >= minSwingATR * localAtr,
        label,
      };
      swings.push(sw);
      prevHigh = sw;
      if (!isLow) prevOpposite = sw;
    }

    if (isLow) {
      const refPrice = prevOpposite && prevOpposite.type === 'HIGH' ? prevOpposite.price : candles[0].high;
      const amplitude = Math.abs(refPrice - c.low);
      const label = !prevLow ? 'SL' : c.low > prevLow.price ? 'HL' : c.low < prevLow.price ? 'LL' : 'EL';
      const sw = {
        id: `${tf}-SL-${c.time}`,
        type: 'LOW',
        tf,
        index: i,
        time: c.time,
        price: c.low,
        confirmedIndex,
        confirmedAt,
        amplitude,
        significant: amplitude >= minSwingATR * localAtr,
        label,
      };
      swings.push(sw);
      prevLow = sw;
      prevOpposite = sw;
    }
  }

  return swings;
}

/** Returns only swings already confirmed at or before `asOfMs`. */
function filterConfirmed(swings, asOfMs) {
  return swings.filter((s) => s.confirmedAt <= asOfMs);
}

/** Latest confirmed swing matching optional type ('HIGH'|'LOW') with `confirmedIndex <= index`. */
function latestSwing(swings, type = null, maxConfirmedIndex = Infinity, predicate = null) {
  for (let i = swings.length - 1; i >= 0; i--) {
    const s = swings[i];
    if (s.confirmedIndex > maxConfirmedIndex) continue;
    if (type && s.type !== type) continue;
    if (predicate && !predicate(s)) continue;
    return s;
  }
  return null;
}

module.exports = { detectSwings, filterConfirmed, latestSwing };
