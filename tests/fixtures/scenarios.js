'use strict';

const { ny, mirror } = require('../helpers');
const { tfMs, tradingDayStart } = require('../../src/utils/time');

/**
 * Builds a deterministic, complete multi-timeframe dataset where a clean bullish
 * ICT Complete Entry Model triggers during the London Kill Zone on 2026-12-16 at 03:15 NY.
 *
 * Price map (BUY):
 *   - D1 & H4: clear bullish structure (BOS), H4 dealing range [2300, 2400], EQ = 2350
 *   - Asian Session (20:00-02:00 NY): low = 2340.00 (SSL), high = 2352.00 (BSL)
 *   - PDH = 2375.00, H4 Range High = 2400.00 (DOL)
 *   - London KZ (02:00-05:00 NY):
 *       02:30-03:00: forms M5 pre-sweep swing high at 2344.00
 *       03:00-03:05: sweeps Asian Low 2340.00 down to 2338.00 and closes back at 2340.80
 *       03:05-03:10: strong displacement candle up 2340.80 -> 2347.50 (closes > 2344.00)
 *       03:10-03:15: continuation candle 2347.50 -> 2348.50 (low 2346.00) -> bullish FVG [2341.20, 2346.00]
 *   - Wait: FVG top 2346.00 <= H4 EQ 2350.00 (in H4 discount!).
 *   - Risk (from 2346 + 0.2 spread to ~2337.7 SL) ≈ 8.5 -> wait: to get TP1 RR >= 2, make Asian High 2366 and
 *     keep H4 range [2280, 2420] (EQ 2350), PDH 2385, H4 Range High 2420!
 *     Then risk ≈ 6.5 (entry ~2344.5, SL ~2338), TP1 = 2362 (RR ~2.7), TP2 = 2385 (RR ~6.2), TP3 = 2420!
 */
function buildBullishCEMScenario() {
  const targetDay = ny('2026-12-16T03:15');
  const dayStart = tradingDayStart(targetDay, 17); // 2026-12-15 17:00 NY

  // ---- D1 (30 completed trading days ending 2026-12-15 17:00 NY) ----
  const d1 = [];
  const d1Prices = [
    2210, 2215, 2225, 2235, 2245, 2255, // rally to 2255
    2248, 2240, 2232, 2238, 2250, 2268, // pullback to 2232, BOS > 2255
    2280, 2295, 2310, 2325, 2315, 2305, // rally 2325, pullback 2305
    2318, 2335, 2355, 2375, 2390, 2405, // BOS > 2325, reach 2405
    2395, 2380, 2368, 2360, 2355, 2348, // pullback into discount; last day is previous day
  ];
  for (let i = 0; i < d1Prices.length; i++) {
    const daysBack = d1Prices.length - i;
    const t = tradingDayStart(dayStart - (daysBack - 0.5) * 24 * 3600_000, 17);
    const prev = i === 0 ? d1Prices[0] - 5 : d1Prices[i - 1];
    const close = d1Prices[i];
    const open = prev;
    let high = Math.max(open, close) + 6;
    let low = Math.min(open, close) - 6;
    if (i === d1Prices.length - 1) {
      // Previous day candle: PDL = 2320, PDH = 2385
      high = 2385;
      low = 2320;
    }
    d1.push({ time: t, open, high, low, close, volume: 5000, spread: 0.25, complete: true });
  }
  // Ensure strict ascending unique times (DST safe)
  const d1Clean = [];
  for (const c of d1) {
    if (!d1Clean.length || c.time > d1Clean[d1Clean.length - 1].time) d1Clean.push(c);
  }

  // ---- H4 (60 bars ending 2026-12-16 01:00 NY) ----
  // Range: clear bullish BOS above 2340, protected low at 2280, high at 2420 -> EQ = 2350
  const h4End = ny('2026-12-16T01:00');
  const h4Step = tfMs('H4');
  const h4Closes = [
    2260, 2265, 2270, 2275, 2282, 2290, 2300, 2312, 2325, 2340, // SH 2340 at idx 9
    2330, 2318, 2305, 2295, 2285, 2280, 2288, 2298, 2310, 2325, // SL 2280 at idx 15
    2345, 2360, 2372, 2385, 2398, 2410, 2420, 2412, 2404, 2396, // BOS at 20, high 2420 at 26
    2390, 2385, 2380, 2376, 2372, 2368, 2365, 2362, 2360, 2358,
    2356, 2354, 2352, 2350, 2349, 2348, 2347, 2346, 2345, 2344,
    2344, 2345, 2344, 2343, 2344, 2345, 2344, 2345, 2346, 2346,
  ];
  const h4 = h4Closes.map((close, i) => {
    const t = h4End - (h4Closes.length - i) * h4Step;
    const open = i === 0 ? close - 2 : h4Closes[i - 1];
    let high = Math.max(open, close) + 1.5;
    let low = Math.min(open, close) - 1.5;
    if (i === 9) high = 2340;
    if (i === 15) low = 2280;
    if (i === 26) high = 2420;
    return { time: t, open, high, low, close, volume: 1200, spread: 0.25, complete: true };
  });

  // ---- M5 (from 2026-12-15 18:00 NY through 2026-12-16 03:10 NY, closing at 03:15 NY) ----
  const m5Start = ny('2026-12-15T18:00');
  const m5LastOpen = ny('2026-12-16T03:10');
  const m5Step = tfMs('M5');
  const asianStart = ny('2026-12-15T20:00');
  const asianEnd = ny('2026-12-16T02:00');

  const m5 = [];
  let prev = 2348;
  for (let t = m5Start; t <= m5LastOpen; t += m5Step) {
    let open = prev;
    let close = prev;
    let high = prev + 0.4;
    let low = prev - 0.4;

    if (t >= asianStart && t < asianEnd) {
      // Gentle oscillation inside [2340.0, 2362.0] with exact Asian Low at 23:00 and Asian High at 00:30
      const idx = Math.round((t - asianStart) / m5Step);
      const mid = 2349 + Math.sin(idx / 6) * 4;
      open = prev;
      close = mid;
      high = Math.max(open, close) + 0.5;
      low = Math.min(open, close) - 0.5;
      if (t === ny('2026-12-15T23:00')) {
        low = 2340.0;
        close = 2343.0;
      } else if (t === ny('2026-12-16T00:30')) {
        high = 2362.0;
        close = 2358.0;
      } else {
        low = Math.max(low, 2341.0);
        high = Math.min(high, 2360.0);
      }
    } else if (t >= asianEnd && t < ny('2026-12-16T02:35')) {
      // Quiet consolidation near 2342-2343 so ATR(M5) stays small (~1.0-1.2)
      close = 2342.4 + ((t / m5Step) % 2 ? 0.3 : -0.3);
      high = Math.max(open, close) + 0.3;
      low = Math.min(open, close) - 0.3;
    } else if (t === ny('2026-12-16T02:35')) {
      open = 2342.2; close = 2343.0; high = 2343.2; low = 2342.0;
    } else if (t === ny('2026-12-16T02:40')) {
      // Pre-sweep M5 swing high = 2344.20 (confirmed after 02:50 closes)
      open = 2343.0; close = 2343.6; high = 2344.2; low = 2342.8;
    } else if (t === ny('2026-12-16T02:45')) {
      open = 2343.6; close = 2342.8; high = 2343.7; low = 2342.5;
    } else if (t === ny('2026-12-16T02:50')) {
      open = 2342.8; close = 2342.0; high = 2342.9; low = 2341.8;
    } else if (t === ny('2026-12-16T02:55')) {
      open = 2342.0; close = 2341.2; high = 2342.1; low = 2341.0; // down bar 1 (CISD/OB seed)
    } else if (t === ny('2026-12-16T03:00')) {
      // Sweep of Asian Low (2340.00): wicks to 2338.80, closes back above at 2340.60 (down bar 2 -> CISD level 2342.0)
      open = 2341.2; close = 2340.6; high = 2341.4; low = 2338.8; // c1 high = 2341.4
    } else if (t === ny('2026-12-16T03:05')) {
      // Strong bullish displacement candle (body = 6.2, closes 2346.8 > 2344.2 swing high!)
      open = 2340.6; close = 2346.8; high = 2347.0; low = 2340.5; // c2
    } else if (t === ny('2026-12-16T03:10')) {
      // Confirms bullish FVG [2341.4, 2344.8] and extends displacement high past 2R
      open = 2346.8; close = 2349.6; high = 2350.0; low = 2344.8; // c3
    } else {
      close = 2348;
      high = 2349;
      low = 2347;
    }

    m5.push({ time: t, open, high, low, close, volume: 200, spread: 0.25, complete: true });
    prev = close;
  }

  // ---- H1 (24 bars ending 2026-12-16 03:00 NY; clear bullish BOS) ----
  const h1End = ny('2026-12-16T03:00');
  const h1Step = tfMs('H1');
  const h1Closes = [
    2305, 2310, 2316, 2322, 2328, 2335, // SH 2335 at idx 5
    2330, 2324, 2320, 2316, 2321, 2328, // SL 2316 at idx 9
    2338, 2345, 2350, 2354, 2358, 2356, // BOS > 2335 at idx 12
    2353, 2351, 2349, 2347, 2345, 2342, // pullback into H4 discount
  ];
  const h1 = h1Closes.map((close, i) => {
    const t = h1End - (h1Closes.length - i) * h1Step;
    const open = i === 0 ? close - 2 : h1Closes[i - 1];
    let high = Math.max(open, close) + 1.0;
    let low = Math.min(open, close) - 1.0;
    if (i === 5) high = 2335;
    if (i === 9) low = 2316;
    return { time: t, open, high, low, close, volume: 600, spread: 0.25, complete: true };
  });

  // ---- M15 aggregated directly from M5 ----
  const { aggregate } = require('../../src/data/aggregator');
  const m15 = aggregate(m5, 'M5', 'M15', { now: targetDay, boundaryHourNY: 17 });

  return {
    asOfMs: targetDay,
    candlesByTf: { D1: d1Clean, H4: h4, H1: h1, M15: m15, M5: m5, M1: [] },
  };
}

function buildBearishCEMScenario() {
  const b = buildBullishCEMScenario();
  const pivot = 2350;
  return {
    asOfMs: b.asOfMs,
    candlesByTf: {
      D1: mirror(b.candlesByTf.D1, pivot),
      H4: mirror(b.candlesByTf.H4, pivot),
      H1: mirror(b.candlesByTf.H1, pivot),
      M15: mirror(b.candlesByTf.M15, pivot),
      M5: mirror(b.candlesByTf.M5, pivot),
      M1: [],
    },
  };
}

/** Silver Bullet scenario at 10:15 NY (first displacement FVG in 10:00-11:00 NY). */
function buildBullishSilverBulletScenario() {
  const base = buildBullishCEMScenario();
  const m5 = [...base.candlesByTf.M5];
  const m5Step = tfMs('M5');
  const start = ny('2026-12-16T03:15');
  const end = ny('2026-12-16T10:10');
  let prev = 2342.0;
  for (let t = start; t <= end; t += m5Step) {
    let open = prev;
    let close = 2342.0 + ((t / m5Step) % 2 ? 0.2 : -0.2);
    let high = Math.max(open, close) + 0.3;
    let low = Math.min(open, close) - 0.3;
    if (t === ny('2026-12-16T09:55')) {
      open = 2342.0; close = 2341.0; high = 2342.1; low = 2340.5;
    } else if (t === ny('2026-12-16T10:00')) {
      // Displacement c2 inside 10:00-11:00 SB window
      open = 2341.0; close = 2345.0; high = 2345.2; low = 2340.9;
    } else if (t === ny('2026-12-16T10:05')) {
      open = 2345.0; close = 2346.0; high = 2346.4; low = 2344.2; // FVG [2342.1, 2344.2]
    } else if (t === ny('2026-12-16T10:10')) {
      open = 2346.0; close = 2346.5; high = 2346.8; low = 2345.5;
    }
    m5.push({ time: t, open, high, low, close, volume: 180, spread: 0.2, complete: true });
    prev = close;
  }
  const asOfMs = ny('2026-12-16T10:15');
  const { aggregate } = require('../../src/data/aggregator');
  const m15 = aggregate(m5, 'M5', 'M15', { now: asOfMs, boundaryHourNY: 17 });
  return {
    asOfMs,
    candlesByTf: { ...base.candlesByTf, M5: m5, M15: m15 },
  };
}

module.exports = { buildBullishCEMScenario, buildBearishCEMScenario, buildBullishSilverBulletScenario };
