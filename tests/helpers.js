'use strict';

const { DateTime } = require('luxon');
const { tfMs } = require('../src/utils/time');

process.env.NODE_ENV = 'test';

/** UTC ms from an ISO string interpreted in New York time. */
function ny(iso) {
  return DateTime.fromISO(iso, { zone: 'America/New_York' }).toMillis();
}

function utc(iso) {
  return DateTime.fromISO(iso, { zone: 'utc' }).toMillis();
}

/**
 * Build candles from [open, high, low, close] tuples.
 * @param {Array<number[]>} rows
 * @param {string} tf
 * @param {number} startMs open time of first candle
 */
function candles(rows, tf = 'M5', startMs = utc('2026-03-02T00:00:00')) {
  const step = tfMs(tf);
  return rows.map(([o, h, l, c], i) => ({
    time: startMs + i * step,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 100,
    spread: 0.2,
    complete: true,
  }));
}

/**
 * Mirror candles around a pivot price (bullish <-> bearish). Prices p -> 2*pivot - p,
 * high/low swapped, open/close mirrored. Used to derive bearish tests from bullish ones.
 */
function mirror(list, pivot = 2000) {
  return list.map((c) => ({
    ...c,
    open: 2 * pivot - c.open,
    close: 2 * pivot - c.close,
    high: 2 * pivot - c.low,
    low: 2 * pivot - c.high,
  }));
}

/** Simple candle path generator: interpolates between waypoints with small deterministic noise. */
function pathCandles(waypoints, tf, startMs, { noise = 0.3, seed = 7 } = {}) {
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  const out = [];
  const step = tfMs(tf);
  let t = startMs;
  let prev = waypoints[0][1];
  for (let w = 1; w < waypoints.length; w++) {
    const [bars, target] = [waypoints[w][0], waypoints[w][1]];
    const from = prev;
    for (let b = 1; b <= bars; b++) {
      const open = prev;
      const close = from + ((target - from) * b) / bars;
      const hi = Math.max(open, close) + rnd() * noise;
      const lo = Math.min(open, close) - rnd() * noise;
      out.push({ time: t, open, high: hi, low: lo, close, volume: 100, spread: 0.2, complete: true });
      prev = close;
      t += step;
    }
  }
  return out;
}

module.exports = { ny, utc, candles, mirror, pathCandles };
