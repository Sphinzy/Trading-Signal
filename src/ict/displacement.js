'use strict';

const { body, range, isBull, isBear, atrAt } = require('../utils/math');

/**
 * Checks whether a single candle qualifies as a displacement candle in `direction`
 * ('BULLISH' | 'BEARISH').
 */
function hasDisplacementCandle(candles, index, direction, atr, cfg) {
  const c = candles[index];
  if (!c) return false;
  const r = range(c);
  if (r <= 0) return false;
  const b = body(c);
  const a = atrAt(atr, index, candles);
  if (direction === 'BULLISH') {
    if (!isBull(c)) return false;
    const closePos = (c.high - c.close) / r; // 0 = closed at high
    return b >= cfg.singleBodyATR * a && b / r >= cfg.singleBodyRatio && closePos <= cfg.singleCloseOuterPct;
  }
  if (!isBear(c)) return false;
  const closePos = (c.close - c.low) / r; // 0 = closed at low
  return b >= cfg.singleBodyATR * a && b / r >= cfg.singleBodyRatio && closePos <= cfg.singleCloseOuterPct;
}

/**
 * Evaluates whether the leg `candles[startIndex .. endIndex]` exhibits institutional displacement.
 *
 * Qualifies when at least one holds:
 *   1. Single candle: body >= singleBodyATR * ATR, body/range >= singleBodyRatio,
 *      close in the outer singleCloseOuterPct of its range.
 *   2. Sequence: 2..3 consecutive same-direction candles, each body/range >= seqBodyRatio,
 *      net move >= seqNetATR * ATR.
 * AND (when cfg.requireFvg is true) the leg leaves at least one FVG of the same direction
 * whose 3-candle pattern is fully confirmed within [startIndex, endIndex].
 */
function detectDisplacement(candles, { startIndex, endIndex, direction, atr = [], fvgs = [], config }) {
  const cfg = config.displacement || config;
  const lo = Math.max(0, startIndex);
  const hi = Math.min(candles.length - 1, endIndex);
  if (hi < lo) {
    return { valid: false, kind: null, strength: 0, netMove: 0, atr: 0, hasFvg: false, fvgIds: [] };
  }

  let singleMatch = false;
  let seqMatch = false;
  let bestStrength = 0;

  for (let i = lo; i <= hi; i++) {
    if (hasDisplacementCandle(candles, i, direction, atr, cfg)) {
      singleMatch = true;
      const a = atrAt(atr, i, candles);
      bestStrength = Math.max(bestStrength, body(candles[i]) / a);
    }
  }

  const sameDir = (c) => (direction === 'BULLISH' ? isBull(c) : isBear(c));
  for (let len = cfg.seqMinBars; len <= cfg.seqMaxBars; len++) {
    for (let i = lo; i + len - 1 <= hi; i++) {
      let ok = true;
      for (let k = i; k < i + len; k++) {
        const c = candles[k];
        const r = range(c);
        if (!sameDir(c) || r <= 0 || body(c) / r < cfg.seqBodyRatio) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const net = direction === 'BULLISH'
        ? candles[i + len - 1].close - candles[i].open
        : candles[i].open - candles[i + len - 1].close;
      const a = atrAt(atr, i + len - 1, candles);
      if (net >= cfg.seqNetATR * a) {
        seqMatch = true;
        bestStrength = Math.max(bestStrength, net / a);
      }
    }
  }

  const refAtr = atrAt(atr, hi, candles);
  const netMove = direction === 'BULLISH'
    ? Math.max(...candles.slice(lo, hi + 1).map((c) => c.high)) - Math.min(...candles.slice(lo, hi + 1).map((c) => c.low))
    : Math.max(...candles.slice(lo, hi + 1).map((c) => c.high)) - Math.min(...candles.slice(lo, hi + 1).map((c) => c.low));
  const legStrength = refAtr > 0 ? netMove / refAtr : 0;

  // FVG created by this leg (middle candle c2 inside [lo, hi], confirmed candle c3 <= hi)
  const matchingFvgs = fvgs.filter(
    (z) =>
      z.type === 'FVG' &&
      z.direction === direction &&
      z.originIndex >= lo &&
      z.confirmedIndex <= hi &&
      z.state !== 'INVALIDATED'
  );
  const hasFvg = matchingFvgs.length > 0;
  const priceImpulseOk = singleMatch || seqMatch;
  const valid = priceImpulseOk && (!cfg.requireFvg || hasFvg);
  const kind = singleMatch && seqMatch ? 'BOTH' : singleMatch ? 'SINGLE' : seqMatch ? 'SEQUENCE' : null;

  return {
    valid,
    kind,
    strength: Number(Math.max(bestStrength, legStrength).toFixed(2)),
    netMove: Number(netMove.toFixed(4)),
    atr: Number(refAtr.toFixed(4)),
    hasFvg,
    fvgIds: matchingFvgs.map((z) => z.id),
  };
}

module.exports = { hasDisplacementCandle, detectDisplacement };
