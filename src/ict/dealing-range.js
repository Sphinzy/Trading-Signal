'use strict';

const { atrAt } = require('../utils/math');
const { highestBetween, lowestBetween } = require('./market-structure');

/**
 * Computes the active dealing range from confirmed market structure (spec §2.5):
 *   - BULLISH: protectedLow -> highest high since the latest bullish BOS (or CHoCH).
 *   - BEARISH: highest protectedHigh -> lowest low since the latest bearish BOS (or CHoCH).
 *   - Both ends should represent a significant swing move (amplitude >= minSwingATR * ATR).
 */
function computeDealingRange(candles, { swings = [], structure, atr = [], tf, minSwingATR = 1.0 } = {}) {
  if (!candles.length || !structure || structure.state === 'UNDEFINED') {
    return { valid: false, tf, reason: 'UNDEFINED_STRUCTURE' };
  }

  const lastIdx = candles.length - 1;
  const sigLows = swings.filter((s) => s.type === 'LOW' && s.significant);
  const sigHighs = swings.filter((s) => s.type === 'HIGH' && s.significant);
  const localAtr = atrAt(atr, lastIdx, candles);

  const lastDirEvent = [...structure.events].reverse().find((e) => e.direction === structure.state);
  const sinceIdx = lastDirEvent ? lastDirEvent.breakIndex : 0;

  if (structure.state === 'BULLISH') {
    const lowRef = structure.protectedLow || sigLows[sigLows.length - 1];
    if (!lowRef) return { valid: false, tf, reason: 'NO_PROTECTED_LOW' };
    const highRef = highestBetween(candles, Math.min(sinceIdx, lastIdx), lastIdx);
    if (!highRef || highRef.price <= lowRef.price) return { valid: false, tf, reason: 'INVALID_BOUNDS' };
    const span = highRef.price - lowRef.price;
    const valid = span >= minSwingATR * localAtr;
    return {
      valid,
      reason: valid ? null : 'INSUFFICIENT_RANGE',
      tf,
      direction: 'BULLISH',
      low: lowRef.price,
      high: highRef.price,
      eq: (lowRef.price + highRef.price) / 2,
      span,
      lowTime: lowRef.time,
      lowIndex: lowRef.index,
      highTime: highRef.time,
      highIndex: highRef.index,
    };
  }

  const highRef = structure.protectedHigh || sigHighs[sigHighs.length - 1];
  if (!highRef) return { valid: false, tf, reason: 'NO_PROTECTED_HIGH' };
  const lowRef = lowestBetween(candles, Math.min(sinceIdx, lastIdx), lastIdx);
  if (!lowRef || lowRef.price >= highRef.price) return { valid: false, tf, reason: 'INVALID_BOUNDS' };
  const span = highRef.price - lowRef.price;
  const valid = span >= minSwingATR * localAtr;
  return {
    valid,
    reason: valid ? null : 'INSUFFICIENT_RANGE',
    tf,
    direction: 'BEARISH',
    low: lowRef.price,
    high: highRef.price,
    eq: (lowRef.price + highRef.price) / 2,
    span,
    lowTime: lowRef.time,
    lowIndex: lowRef.index,
    highTime: highRef.time,
    highIndex: highRef.index,
  };
}

module.exports = { computeDealingRange };
