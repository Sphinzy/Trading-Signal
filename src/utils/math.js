'use strict';

function round(value, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * f) / f;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function body(c) {
  return Math.abs(c.close - c.open);
}

function range(c) {
  return c.high - c.low;
}

function isBull(c) {
  return c.close > c.open;
}

function isBear(c) {
  return c.close < c.open;
}

/**
 * Wilder ATR. Returns an array aligned with candles; entries before `period - 1` are NaN.
 * ATR[i] uses candles 0..i only (no look-ahead).
 */
function atrSeries(candles, period = 14) {
  const out = new Array(candles.length).fill(NaN);
  if (candles.length < period) return out;
  const tr = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const pc = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
  });
  let sum = 0;
  for (let i = 0; i < period; i++) sum += tr[i];
  out[period - 1] = sum / period;
  for (let i = period; i < candles.length; i++) {
    out[i] = (out[i - 1] * (period - 1) + tr[i]) / period;
  }
  return out;
}

/** ATR value usable at index i (falls back to the first available value, then to the candle range). */
function atrAt(atr, i, candles) {
  if (i >= 0 && Number.isFinite(atr[i])) return atr[i];
  const first = atr.findIndex(Number.isFinite);
  if (first >= 0) return atr[first];
  if (candles && candles.length) {
    const n = Math.min(candles.length, 14);
    let s = 0;
    for (let k = 0; k < n; k++) s += range(candles[k]);
    return s / n || 1;
  }
  return 1;
}

/** Index of the last element with key(el) <= value in a sorted array; -1 if none. */
function lastIndexLE(arr, value, key = (x) => x) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) <= value) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Index of the first element with key(el) >= value; arr.length if none. */
function firstIndexGE(arr, value, key = (x) => x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function overlap(a, b) {
  const top = Math.min(a.top, b.top);
  const bottom = Math.max(a.bottom, b.bottom);
  return top >= bottom ? { top, bottom } : null;
}

module.exports = { round, clamp, body, range, isBull, isBear, atrSeries, atrAt, lastIndexLE, firstIndexGE, overlap };
