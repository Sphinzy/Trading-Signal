'use strict';

const { closeTime } = require('../utils/time');
const { body, range, isBull, isBear, atrAt, overlap, round } = require('../utils/math');
const { detectDisplacement } = require('./displacement');

/**
 * Updates a PD Array's lifecycle state strictly on candles AFTER `confirmedIndex`:
 *   FRESH -> MITIGATED -> FILLED | INVALIDATED
 * Invalidated on a body CLOSE beyond the far edge.
 */
function evolveZone(zone, candles, tf) {
  const z = { ...zone, state: 'FRESH', fillPct: 0, mitigatedAt: null, invalidatedAt: null };
  const height = Math.max(1e-9, z.top - z.bottom);
  for (let i = z.confirmedIndex + 1; i < candles.length; i++) {
    const c = candles[i];
    const cClose = closeTime(c.time, tf);
    if (z.direction === 'BULLISH') {
      if (c.close < z.bottom) {
        z.state = 'INVALIDATED';
        z.fillPct = 1;
        z.invalidatedAt = cClose;
        z.invalidatedIndex = i;
        break;
      }
      if (c.low <= z.top) {
        const depth = (z.top - Math.max(c.low, z.bottom)) / height;
        z.fillPct = Math.max(z.fillPct, Math.min(1, round(depth, 4)));
        if (!z.mitigatedAt) z.mitigatedAt = cClose;
        z.state = z.fillPct >= 1 ? 'FILLED' : 'MITIGATED';
      }
    } else {
      if (c.close > z.top) {
        z.state = 'INVALIDATED';
        z.fillPct = 1;
        z.invalidatedAt = cClose;
        z.invalidatedIndex = i;
        break;
      }
      if (c.high >= z.bottom) {
        const depth = (Math.min(c.high, z.top) - z.bottom) / height;
        z.fillPct = Math.max(z.fillPct, Math.min(1, round(depth, 4)));
        if (!z.mitigatedAt) z.mitigatedAt = cClose;
        z.state = z.fillPct >= 1 ? 'FILLED' : 'MITIGATED';
      }
    }
  }
  return z;
}

function makeZone(base, candles, tf) {
  const top = Math.max(base.top, base.bottom);
  const bottom = Math.min(base.top, base.bottom);
  const z = {
    entryEligible: true,
    sourceLegId: null,
    ...base,
    tf,
    top,
    bottom,
    ce: (top + bottom) / 2,
    confirmedAt: closeTime(candles[base.confirmedIndex].time, tf),
  };
  return evolveZone(z, candles, tf);
}

/** 1. Fair Value Gap (FVG) */
function detectFVGs(candles, { tf, atr = [], cfg }) {
  const out = [];
  for (let i = 1; i < candles.length - 1; i++) {
    const c1 = candles[i - 1];
    const c2 = candles[i];
    const c3 = candles[i + 1];
    const minSize = cfg.fvgMinATR * atrAt(atr, i, candles);
    if (c3.low > c1.high && c3.low - c1.high >= minSize) {
      out.push(
        makeZone(
          {
            id: `${tf}-FVG-B-${c2.time}`,
            type: 'FVG',
            direction: 'BULLISH',
            top: c3.low,
            bottom: c1.high,
            originIndex: i,
            originTime: c2.time,
            confirmedIndex: i + 1,
          },
          candles,
          tf
        )
      );
    } else if (c3.high < c1.low && c1.low - c3.high >= minSize) {
      out.push(
        makeZone(
          {
            id: `${tf}-FVG-S-${c2.time}`,
            type: 'FVG',
            direction: 'BEARISH',
            top: c1.low,
            bottom: c3.high,
            originIndex: i,
            originTime: c2.time,
            confirmedIndex: i + 1,
          },
          candles,
          tf
        )
      );
    }
  }
  return out;
}

/** 2. Inversion Fair Value Gap (IFVG): invalidated FVG flipped to opposite polarity. */
function detectIFVGs(fvgs, candles, { tf }) {
  const out = [];
  for (const f of fvgs) {
    if (f.state !== 'INVALIDATED' || f.invalidatedIndex == null) continue;
    const dir = f.direction === 'BEARISH' ? 'BULLISH' : 'BEARISH';
    out.push(
      makeZone(
        {
          id: `${tf}-IFVG-${dir[0]}-${candles[f.invalidatedIndex].time}-${f.originTime}`,
          type: 'IFVG',
          direction: dir,
          top: f.top,
          bottom: f.bottom,
          originIndex: f.invalidatedIndex,
          originTime: candles[f.invalidatedIndex].time,
          confirmedIndex: f.invalidatedIndex,
          parentFvgId: f.id,
          entryEligible: false,
        },
        candles,
        tf
      )
    );
  }
  return out;
}

/** 3. Balanced Price Range (BPR): overlapping bull + bear FVG within bprMaxBarsApart. */
function detectBPRs(fvgs, candles, { tf, cfg }) {
  const out = [];
  for (let i = 0; i < fvgs.length; i++) {
    for (let j = i + 1; j < fvgs.length; j++) {
      const a = fvgs[i];
      const b = fvgs[j];
      if (b.originIndex - a.originIndex > cfg.bprMaxBarsApart) break;
      if (a.direction === b.direction) continue;
      const ov = overlap(a, b);
      if (!ov || ov.top <= ov.bottom) continue;
      const later = b.confirmedIndex >= a.confirmedIndex ? b : a;
      out.push(
        makeZone(
          {
            id: `${tf}-BPR-${later.direction[0]}-${a.originTime}-${b.originTime}`,
            type: 'BPR',
            direction: later.direction,
            top: ov.top,
            bottom: ov.bottom,
            originIndex: later.originIndex,
            originTime: later.originTime,
            confirmedIndex: later.confirmedIndex,
            components: [a.id, b.id],
          },
          candles,
          tf
        )
      );
    }
  }
  return out;
}

/**
 * Helper: finds the last consecutive opposite-close candle run immediately preceding
 * a displacement leg starting around `legStartIndex` and confirming at `breakIndex`.
 */
function detectOrderBlockForLeg(candles, { tf, legStartIndex, breakIndex, direction, sourceLegId = null, cfg }) {
  const isOpp = (c) => (direction === 'BULLISH' ? isBear(c) : isBull(c));
  const isSame = (c) => (direction === 'BULLISH' ? isBull(c) : isBear(c));

  // Find first same-direction impulse candle at or after legStartIndex
  let impulseStart = Math.max(0, legStartIndex);
  while (impulseStart < breakIndex && !isSame(candles[impulseStart])) impulseStart++;

  // Walk backwards from impulseStart - 1 (or legStartIndex if it itself is opposite) to find the run
  let runEnd = impulseStart - 1;
  while (runEnd >= Math.max(0, legStartIndex - 5) && !isOpp(candles[runEnd])) runEnd--;
  if (runEnd < 0 || !isOpp(candles[runEnd])) return null;

  let runStart = runEnd;
  while (runStart > 0 && isOpp(candles[runStart - 1]) && runEnd - (runStart - 1) < 5) runStart--;

  const slice = candles.slice(runStart, runEnd + 1);
  const top = cfg.obUseWicks
    ? Math.max(...slice.map((c) => c.high))
    : Math.max(...slice.map((c) => Math.max(c.open, c.close)));
  const bottom = cfg.obUseWicks
    ? Math.min(...slice.map((c) => c.low))
    : Math.min(...slice.map((c) => Math.min(c.open, c.close)));
  if (top <= bottom) return null;

  // Reject if a candle between runEnd+1 and breakIndex already closed through the far edge
  for (let i = runEnd + 1; i <= breakIndex; i++) {
    if (direction === 'BULLISH' && candles[i].close < bottom) return null;
    if (direction === 'BEARISH' && candles[i].close > top) return null;
  }

  return makeZone(
    {
      id: `${tf}-OB-${direction[0]}-${candles[runStart].time}-${breakIndex}`,
      type: 'OB',
      direction,
      top,
      bottom,
      originIndex: runStart,
      originEndIndex: runEnd,
      originTime: candles[runStart].time,
      confirmedIndex: breakIndex,
      sourceLegId,
    },
    candles,
    tf
  );
}

/** 4. Order Blocks from structural BOS/CHoCH events backed by displacement. */
function detectOrderBlocks(candles, { tf, structure, atr, fvgs, config }) {
  const out = [];
  if (!structure || !structure.events) return out;
  for (const ev of structure.events) {
    const legStart = ev.legStartIndex ?? Math.max(0, ev.breakIndex - 5);
    const disp = detectDisplacement(candles, {
      startIndex: legStart,
      endIndex: ev.breakIndex,
      direction: ev.direction,
      atr,
      fvgs,
      config,
    });
    if (!disp.valid) continue;
    const ob = detectOrderBlockForLeg(candles, {
      tf,
      legStartIndex: legStart,
      breakIndex: ev.breakIndex,
      direction: ev.direction,
      sourceLegId: `${tf}-${ev.type}-${ev.breakTime}`,
      cfg: config.pdArrays,
    });
    if (ob) out.push(ob);
  }
  return out;
}

/**
 * 5 & 6. Breaker Block (BB) and Mitigation Block (MB).
 *   Bullish sequence: swing low L1 -> swing high H (with up-close candle(s)) -> swing low L2 -> close above H.
 *     - If L2 < L1 (swept SSL) -> Breaker Block (BB).
 *     - If L2 > L1 (failure swing) -> Mitigation Block (MB).
 *   Bearish: mirror image.
 */
function detectBreakersAndMitigation(candles, { tf, swings, cfg }) {
  const bb = [];
  const mb = [];
  if (!swings || swings.length < 3) return { bb, mb };

  const used = new Set();
  for (let s = 2; s < swings.length; s++) {
    const c = swings[s];
    const b = swings[s - 1];
    const a = swings[s - 2];

    if (a.type === 'LOW' && b.type === 'HIGH' && c.type === 'LOW') {
      const startScan = Math.max(c.confirmedIndex, b.confirmedIndex) + 1;
      const breakIdx = candles.findIndex((bar, idx) => idx >= startScan && bar.close > b.price);
      if (breakIdx < 0) continue;
      const key = `B-${b.index}-${c.index}`;
      if (used.has(key)) continue;
      used.add(key);

      const zone = candleRunAtSwing(candles, b.index, 'BULLISH', cfg.obUseWicks);
      if (!zone) continue;
      const isBreaker = c.price < a.price;
      const item = makeZone(
        {
          id: `${tf}-${isBreaker ? 'BB' : 'MB'}-B-${candles[b.index].time}`,
          type: isBreaker ? 'BB' : 'MB',
          direction: 'BULLISH',
          top: zone.top,
          bottom: zone.bottom,
          originIndex: b.index,
          originTime: candles[b.index].time,
          confirmedIndex: breakIdx,
          entryEligible: false,
        },
        candles,
        tf
      );
      if (isBreaker) bb.push(item);
      else mb.push(item);
    } else if (a.type === 'HIGH' && b.type === 'LOW' && c.type === 'HIGH') {
      const startScan = Math.max(c.confirmedIndex, b.confirmedIndex) + 1;
      const breakIdx = candles.findIndex((bar, idx) => idx >= startScan && bar.close < b.price);
      if (breakIdx < 0) continue;
      const key = `S-${b.index}-${c.index}`;
      if (used.has(key)) continue;
      used.add(key);

      const zone = candleRunAtSwing(candles, b.index, 'BEARISH', cfg.obUseWicks);
      if (!zone) continue;
      const isBreaker = c.price > a.price;
      const item = makeZone(
        {
          id: `${tf}-${isBreaker ? 'BB' : 'MB'}-S-${candles[b.index].time}`,
          type: isBreaker ? 'BB' : 'MB',
          direction: 'BEARISH',
          top: zone.top,
          bottom: zone.bottom,
          originIndex: b.index,
          originTime: candles[b.index].time,
          confirmedIndex: breakIdx,
          entryEligible: false,
        },
        candles,
        tf
      );
      if (isBreaker) bb.push(item);
      else mb.push(item);
    }
  }
  return { bb, mb };
}

function candleRunAtSwing(candles, idx, direction, useWicks) {
  const match = (c) => (direction === 'BULLISH' ? isBull(c) : isBear(c));
  let end = idx;
  if (!match(candles[end])) {
    if (idx > 0 && match(candles[idx - 1])) end = idx - 1;
    else return null;
  }
  let start = end;
  while (start > 0 && match(candles[start - 1]) && end - (start - 1) < 4) start--;
  const slice = candles.slice(start, end + 1);
  const top = useWicks ? Math.max(...slice.map((c) => c.high)) : Math.max(...slice.map((c) => Math.max(c.open, c.close)));
  const bottom = useWicks ? Math.min(...slice.map((c) => c.low)) : Math.min(...slice.map((c) => Math.min(c.open, c.close)));
  return top > bottom ? { top, bottom } : null;
}

/** 7. Rejection Block (RB): swing candle with long wick >= rbMinWickRatio * range. */
function detectRejectionBlocks(candles, { tf, swings, cfg }) {
  const out = [];
  for (const s of swings || []) {
    const c = candles[s.index];
    const r = range(c);
    if (r <= 0) continue;
    if (s.type === 'LOW') {
      const wick = Math.min(c.open, c.close) - c.low;
      if (wick / r >= cfg.rbMinWickRatio) {
        out.push(
          makeZone(
            {
              id: `${tf}-RB-B-${c.time}`,
              type: 'RB',
              direction: 'BULLISH',
              top: Math.min(c.open, c.close),
              bottom: c.low,
              originIndex: s.index,
              originTime: c.time,
              confirmedIndex: s.confirmedIndex,
              entryEligible: false,
            },
            candles,
            tf
          )
        );
      }
    } else {
      const wick = c.high - Math.max(c.open, c.close);
      if (wick / r >= cfg.rbMinWickRatio) {
        out.push(
          makeZone(
            {
              id: `${tf}-RB-S-${c.time}`,
              type: 'RB',
              direction: 'BEARISH',
              top: c.high,
              bottom: Math.max(c.open, c.close),
              originIndex: s.index,
              originTime: c.time,
              confirmedIndex: s.confirmedIndex,
              entryEligible: false,
            },
            candles,
            tf
          )
        );
      }
    }
  }
  return out;
}

/** 8. Liquidity Void (LV): >= lvMinBars strong consecutive candles, net move >= lvNetATR * ATR. */
function detectLiquidityVoids(candles, { tf, atr, cfg }) {
  const out = [];
  let i = 0;
  while (i < candles.length) {
    const dir = isBull(candles[i]) ? 'BULLISH' : isBear(candles[i]) ? 'BEARISH' : null;
    if (!dir) {
      i++;
      continue;
    }
    const r0 = range(candles[i]);
    if (r0 <= 0 || body(candles[i]) / r0 < cfg.lvBodyRatio) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < candles.length) {
      const c = candles[j];
      const r = range(c);
      const same = dir === 'BULLISH' ? isBull(c) : isBear(c);
      if (!same || r <= 0 || body(c) / r < cfg.lvBodyRatio) break;
      j++;
    }
    const len = j - i;
    if (len >= cfg.lvMinBars) {
      const slice = candles.slice(i, j);
      const top = Math.max(...slice.map((c) => c.high));
      const bottom = Math.min(...slice.map((c) => c.low));
      const net = top - bottom;
      const a = atrAt(atr, j - 1, candles);
      if (net >= cfg.lvNetATR * a) {
        out.push(
          makeZone(
            {
              id: `${tf}-LV-${dir[0]}-${candles[i].time}`,
              type: 'LV',
              direction: dir,
              top,
              bottom,
              originIndex: i,
              originTime: candles[i].time,
              confirmedIndex: j - 1,
              entryEligible: false,
            },
            candles,
            tf
          )
        );
      }
    }
    i = j;
  }
  return out;
}

/** Runs all 8 PD Array detectors for one timeframe. */
function detectPDArrays(candles, { tf, swings = [], structure = null, atr = [], config }) {
  const cfg = config.pdArrays;
  const fvg = detectFVGs(candles, { tf, atr, cfg });
  const ifvg = detectIFVGs(fvg, candles, { tf });
  const bpr = detectBPRs(fvg, candles, { tf, cfg });
  const ob = detectOrderBlocks(candles, { tf, structure, atr, fvgs: fvg, config });
  const { bb, mb } = detectBreakersAndMitigation(candles, { tf, swings, cfg });
  const rb = detectRejectionBlocks(candles, { tf, swings, cfg });
  const lv = detectLiquidityVoids(candles, { tf, atr, cfg });
  const all = [...bpr, ...ob, ...fvg, ...ifvg, ...bb, ...mb, ...rb, ...lv];
  return { fvg, ifvg, bpr, ob, bb, mb, rb, lv, all };
}

/** Finds non-invalidated same-direction zones whose price range intersects `zone`. */
function findConfluences(zone, candidates) {
  const hits = [];
  for (const other of candidates) {
    if (other.id === zone.id) continue;
    if (other.direction !== zone.direction) continue;
    if (other.state === 'INVALIDATED') continue;
    if (zone.componentIds && zone.componentIds.includes(other.id)) continue;
    if (overlap(zone, other)) hits.push(other);
  }
  return hits;
}

module.exports = {
  evolveZone,
  detectFVGs,
  detectIFVGs,
  detectBPRs,
  detectOrderBlockForLeg,
  detectOrderBlocks,
  detectBreakersAndMitigation,
  detectRejectionBlocks,
  detectLiquidityVoids,
  detectPDArrays,
  findConfluences,
};
