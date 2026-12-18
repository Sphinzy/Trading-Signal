'use strict';

const { overlap } = require('../utils/math');

/** Classifies a single price within a dealing range (0 = low, 1 = high, 0.5 = EQ). */
function classifyPrice(price, dealingRange) {
  if (!dealingRange || !dealingRange.valid) return { valid: false, pct: NaN, zone: 'UNKNOWN' };
  const pct = (price - dealingRange.low) / (dealingRange.high - dealingRange.low);
  const zone = pct < 0.5 ? 'DISCOUNT' : pct > 0.5 ? 'PREMIUM' : 'EQUILIBRIUM';
  return { valid: true, pct, zone };
}

/** Evaluates an entry zone ({top, bottom, ce}) against a dealing range. */
function classifyZone(zone, dealingRange) {
  if (!dealingRange || !dealingRange.valid) return { valid: false, inDiscount: false, inPremium: false };
  const top = classifyPrice(zone.top, dealingRange);
  const bottom = classifyPrice(zone.bottom, dealingRange);
  const ce = classifyPrice(zone.ce ?? (zone.top + zone.bottom) / 2, dealingRange);
  return {
    valid: true,
    pctTop: top.pct,
    pctBottom: bottom.pct,
    pctCe: ce.pct,
    inDiscount: zone.top <= dealingRange.eq,
    inPremium: zone.bottom >= dealingRange.eq,
    zone: ce.zone,
  };
}

/**
 * Computes Optimal Trade Entry (OTE) Fibonacci retracement levels from a confirmed
 * displacement leg:
 *   - BUY:  startPrice = sweep extreme (low), endPrice = leg high
 *   - SELL: startPrice = sweep extreme (high), endPrice = leg low
 */
function computeOTE({ direction, startPrice, endPrice, ote = { low: 0.618, ideal: 0.705, high: 0.786 } }) {
  const span = Math.abs(endPrice - startPrice);
  if (span <= 0) return null;
  if (direction === 'BUY' || direction === 'BULLISH') {
    if (endPrice <= startPrice) return null;
    const eq = endPrice - 0.5 * span;
    const level618 = endPrice - ote.low * span;
    const ideal = endPrice - ote.ideal * span;
    const level786 = endPrice - ote.high * span;
    return {
      direction: 'BUY',
      startPrice,
      endPrice,
      span,
      eq,
      level618,
      ideal,
      level786,
      top: level618,
      bottom: level786,
    };
  }
  if (endPrice >= startPrice) return null;
  const eq = endPrice + 0.5 * span;
  const level618 = endPrice + ote.low * span;
  const ideal = endPrice + ote.ideal * span;
  const level786 = endPrice + ote.high * span;
  return {
    direction: 'SELL',
    startPrice,
    endPrice,
    span,
    eq,
    level618,
    ideal,
    level786,
    top: level786,
    bottom: level618,
  };
}

/** Checks whether a PD array overlaps OTE and stays on the favourable side of the leg's 50% EQ. */
function evaluateZoneAgainstOTE(zone, oteLevels) {
  if (!oteLevels) return { overlaps: false, containsIdeal: false, inLegDiscountOrPremium: false };
  const ov = overlap(zone, { top: oteLevels.top, bottom: oteLevels.bottom });
  const containsIdeal = zone.bottom <= oteLevels.ideal && zone.top >= oteLevels.ideal;
  // Spec §2.5: for BUY, an entry zone fully above the leg's 50% is rejected (SELL: fully below).
  const favourable =
    oteLevels.direction === 'BUY' ? zone.bottom < oteLevels.eq : zone.top > oteLevels.eq;
  return {
    overlaps: Boolean(ov),
    containsIdeal,
    inLegDiscountOrPremium: favourable,
  };
}

module.exports = { classifyPrice, classifyZone, computeOTE, evaluateZoneAgainstOTE };
