'use strict';

const { closeTime, tradingDayStart, tradingWeekStart } = require('../utils/time');
const { atrAt } = require('../utils/math');
const { hasDisplacementCandle } = require('./displacement');
const { getLastCompletedSession } = require('./kill-zones');

/**
 * Equal Highs (EQH) / Equal Lows (EQL) on a single timeframe:
 *   >= 2 swings of same type within eqToleranceATR * ATR, >= eqMinBarsApart apart,
 *   with no candle close beyond them in between. Level = extreme of the group.
 */
function detectEqualLevels(candles, swings, { tf, atr, cfg, source }) {
  const out = [];
  const used = new Set();

  for (const type of ['HIGH', 'LOW']) {
    const list = swings.filter((s) => s.type === type);
    for (let i = 0; i < list.length; i++) {
      if (used.has(list[i].index)) continue;
      const group = [list[i]];
      for (let j = i + 1; j < list.length; j++) {
        const prev = group[group.length - 1];
        const cur = list[j];
        if (cur.index - prev.index < cfg.eqMinBarsApart) continue;
        const tol = cfg.eqToleranceATR * atrAt(atr, cur.index, candles);
        if (Math.abs(cur.price - group[0].price) > tol) continue;

        const extreme = type === 'HIGH' ? Math.max(prev.price, cur.price) : Math.min(prev.price, cur.price);
        let violated = false;
        for (let k = prev.index + 1; k < cur.index; k++) {
          if (type === 'HIGH' && candles[k].close > extreme) { violated = true; break; }
          if (type === 'LOW' && candles[k].close < extreme) { violated = true; break; }
        }
        if (!violated) {
          group.push(cur);
          used.add(cur.index);
        }
      }
      if (group.length >= 2) {
        used.add(list[i].index);
        const last = group[group.length - 1];
        const price = type === 'HIGH' ? Math.max(...group.map((g) => g.price)) : Math.min(...group.map((g) => g.price));
        out.push({
          id: `${tf}-${type === 'HIGH' ? 'EQH' : 'EQL'}-${last.time}`,
          side: type === 'HIGH' ? 'BSL' : 'SSL',
          rangeType: 'ERL',
          source,
          label: `${tf} ${type === 'HIGH' ? 'EQH' : 'EQL'}`,
          tf,
          price,
          formedAt: last.confirmedAt,
          originTime: last.time,
          weight: cfg.weights[source] ?? 2,
          touches: group.length,
          state: 'UNTAPPED',
        });
      }
    }
  }
  return out;
}

function sessionHighLowPools(candles, window, source, labelPrefix, weights) {
  if (!window || !candles || !candles.length) return [];
  const inside = candles.filter((c) => c.time >= window.startMs && c.time < window.endMs);
  if (!inside.length) return [];
  const high = Math.max(...inside.map((c) => c.high));
  const low = Math.min(...inside.map((c) => c.low));
  return [
    {
      id: `${source}-H-${window.startMs}`,
      side: 'BSL',
      rangeType: 'ERL',
      source,
      label: `${labelPrefix} High`,
      tf: 'SESSION',
      price: high,
      formedAt: window.endMs,
      originTime: window.startMs,
      weight: weights[source] ?? 2,
      state: 'UNTAPPED',
    },
    {
      id: `${source}-L-${window.startMs}`,
      side: 'SSL',
      rangeType: 'ERL',
      source,
      label: `${labelPrefix} Low`,
      tf: 'SESSION',
      price: low,
      formedAt: window.endMs,
      originTime: window.startMs,
      weight: weights[source] ?? 2,
      state: 'UNTAPPED',
    },
  ];
}

function isUtcSundayStub(c, boundaryHourNY) {
  // Biquote and similar UTC-aligned feeds emit a short Sunday 00:00Z bar (~1-2h of trading).
  // NY-aligned Monday bars open Sunday 17:00 NY (== tradingDayStart) and are NOT stubs.
  return new Date(c.time).getUTCDay() === 0 && c.time !== tradingDayStart(c.time, boundaryHourNY);
}

function previousPeriodPools(d1Candles, asOfMs, boundaryHourNY, weights) {
  const out = [];
  if (!d1Candles || !d1Candles.length) return out;

  const fullDays = d1Candles.filter((c) => !isUtcSundayStub(c, boundaryHourNY));
  const curDay = tradingDayStart(asOfMs, boundaryHourNY);
  const prevDayCandle = [...fullDays].reverse().find((c) => c.time < curDay);
  if (prevDayCandle) {
    out.push(
      {
        id: `PDH-${prevDayCandle.time}`,
        side: 'BSL',
        rangeType: 'ERL',
        source: 'PDH',
        label: 'PDH',
        tf: 'D1',
        price: prevDayCandle.high,
        formedAt: curDay,
        originTime: prevDayCandle.time,
        weight: weights.PDH ?? 4,
        state: 'UNTAPPED',
      },
      {
        id: `PDL-${prevDayCandle.time}`,
        side: 'SSL',
        rangeType: 'ERL',
        source: 'PDL',
        label: 'PDL',
        tf: 'D1',
        price: prevDayCandle.low,
        formedAt: curDay,
        originTime: prevDayCandle.time,
        weight: weights.PDL ?? 4,
        state: 'UNTAPPED',
      }
    );
  }

  const curWeek = tradingWeekStart(asOfMs, boundaryHourNY);
  const prevWeekStart = tradingWeekStart(curWeek - 24 * 3600_000, boundaryHourNY);
  const prevWeekCandles = fullDays.filter((c) => c.time >= prevWeekStart && c.time < curWeek);
  if (prevWeekCandles.length) {
    const pwh = Math.max(...prevWeekCandles.map((c) => c.high));
    const pwl = Math.min(...prevWeekCandles.map((c) => c.low));
    out.push(
      {
        id: `PWH-${prevWeekStart}`,
        side: 'BSL',
        rangeType: 'ERL',
        source: 'PWH',
        label: 'PWH',
        tf: 'W1',
        price: pwh,
        formedAt: curWeek,
        originTime: prevWeekStart,
        weight: weights.PWH ?? 5,
        state: 'UNTAPPED',
      },
      {
        id: `PWL-${prevWeekStart}`,
        side: 'SSL',
        rangeType: 'ERL',
        source: 'PWL',
        label: 'PWL',
        tf: 'W1',
        price: pwl,
        formedAt: curWeek,
        originTime: prevWeekStart,
        weight: weights.PWL ?? 5,
        state: 'UNTAPPED',
      }
    );
  }
  return out;
}

/**
 * Collects all ICT liquidity pools (BSL/SSL, EQH/EQL, PDH/PDL, PWH/PWL,
 * Asian/London High & Low, H4 dealing range ERL, and H4 unfilled FVG/LV IRL).
 */
function buildLiquidityPools({ candlesByTf, swingsByTf, atrsByTf, pdArraysByTf, dealingRangeH4, asOfMs, config }) {
  const cfg = config.liquidity;
  const bh = config.tradingDay.boundaryHourNY;
  const pools = [];

  for (const tf of ['D1', 'H4', 'H1', 'M15']) {
    const swings = swingsByTf[tf] || [];
    const source = `${tf}_SWING`;
    for (const s of swings) {
      if (tf !== 'M15' && !s.significant && swings.some((x) => x.significant)) continue;
      pools.push({
        id: `${source}-${s.type}-${s.time}`,
        side: s.type === 'HIGH' ? 'BSL' : 'SSL',
        rangeType: 'ERL',
        source,
        label: `${tf} ${s.type === 'HIGH' ? 'BSL' : 'SSL'}`,
        tf,
        price: s.price,
        formedAt: s.confirmedAt,
        originTime: s.time,
        weight: cfg.weights[source] ?? 1,
        state: 'UNTAPPED',
      });
    }
  }

  for (const tf of ['H4', 'M15']) {
    pools.push(
      ...detectEqualLevels(candlesByTf[tf] || [], swingsByTf[tf] || [], {
        tf,
        atr: atrsByTf[tf] || [],
        cfg,
        source: `${tf}_EQ`,
      })
    );
  }

  pools.push(...previousPeriodPools(candlesByTf.D1 || [], asOfMs, bh, cfg.weights));

  const sessionSrc = (candlesByTf.M5 && candlesByTf.M5.length) ? candlesByTf.M5 : (candlesByTf.M15 || []);
  const asian = getLastCompletedSession('ASIAN', config.sessions, asOfMs, bh);
  pools.push(...sessionHighLowPools(sessionSrc, asian, 'ASIAN', 'Asian', cfg.weights));
  const london = getLastCompletedSession('LONDON_KZ', config.sessions, asOfMs, bh);
  pools.push(...sessionHighLowPools(sessionSrc, london, 'LONDON', 'London', cfg.weights));

  if (dealingRangeH4 && dealingRangeH4.valid) {
    pools.push(
      {
        id: `H4-RANGE-H-${dealingRangeH4.highTime}`,
        side: 'BSL',
        rangeType: 'ERL',
        source: 'H4_RANGE',
        label: 'H4 Range High',
        tf: 'H4',
        price: dealingRangeH4.high,
        formedAt: closeTime(dealingRangeH4.highTime, 'H4'),
        originTime: dealingRangeH4.highTime,
        weight: cfg.weights.H4_RANGE ?? 4,
        state: 'UNTAPPED',
      },
      {
        id: `H4-RANGE-L-${dealingRangeH4.lowTime}`,
        side: 'SSL',
        rangeType: 'ERL',
        source: 'H4_RANGE',
        label: 'H4 Range Low',
        tf: 'H4',
        price: dealingRangeH4.low,
        formedAt: closeTime(dealingRangeH4.lowTime, 'H4'),
        originTime: dealingRangeH4.lowTime,
        weight: cfg.weights.H4_RANGE ?? 4,
        state: 'UNTAPPED',
      }
    );
  }

  // Internal Range Liquidity (IRL): unfilled H4 FVGs and LVs inside H4 dealing range
  const h4Arrays = pdArraysByTf?.H4;
  if (h4Arrays && dealingRangeH4 && dealingRangeH4.valid) {
    const irlZones = [...(h4Arrays.fvg || []), ...(h4Arrays.lv || [])].filter(
      (z) => (z.state === 'FRESH' || z.state === 'MITIGATED') && z.bottom >= dealingRangeH4.low && z.top <= dealingRangeH4.high
    );
    for (const z of irlZones) {
      pools.push({
        id: `IRL-${z.id}`,
        side: z.direction === 'BEARISH' ? 'BSL' : 'SSL',
        rangeType: 'IRL',
        source: 'IRL_FVG',
        label: `H4 IRL ${z.type}`,
        tf: 'H4',
        price: z.ce,
        formedAt: z.confirmedAt,
        originTime: z.originTime,
        weight: cfg.weights.IRL_FVG ?? 1,
        state: 'UNTAPPED',
      });
    }
  }

  return pools.filter((p) => Number.isFinite(p.price) && p.formedAt <= asOfMs);
}

/**
 * Distinguishes liquidity SWEEPS from liquidity RUNS (breakouts) on `evalCandles` (spec §2.4).
 *   - SSL pool P: candle low < P - minPenetration.
 *     - If candle closes > P -> SWEEP (reclaim on same bar).
 *     - Else if candle is a bearish displacement candle -> RUN immediately.
 *     - Else if a candle within the next `reclaimBars` closes > P -> SWEEP.
 *     - Else -> RUN (once reclaimBars elapse).
 *   - BSL pool P: mirror image.
 *
 * Also checks `htfCandles` (if older than evalCandles) so old pools already blown through
 * days ago aren't falsely treated as UNTAPPED when evalCandles only holds recent M5 bars.
 */
function evaluatePoolsAndSweeps({ pools, evalCandles, tf = 'M5', atr = [], htfCandlesByTf = {}, config }) {
  const cfg = config.liquidity;
  const dispCfg = config.displacement;
  const minPen = cfg.minPenetration || 0;
  const reclaimBars = cfg.reclaimBars ?? 1;
  const evalStart = evalCandles.length ? evalCandles[0].time : Infinity;

  const updated = [];
  const sweeps = [];

  for (const raw of pools) {
    const pool = { ...raw };

    // Pre-check historical taps chronologically across D1 -> H4 -> H1 -> M15 -> M5 before evalCandles window
    // so older HTF pools already traded through before evalStart are not left falsely UNTAPPED.
    if (pool.rangeType === 'ERL' && pool.formedAt < evalStart) {
      const m5 = tf === 'M1' ? (htfCandlesByTf.M5 || []) : [];
      const m15 = tf === 'M15' ? [] : (htfCandlesByTf.M15 || []);
      const h1 = htfCandlesByTf.H1 || [];
      const h4 = htfCandlesByTf.H4 || [];
      const d1 = htfCandlesByTf.D1 || [];
      const m5Start = m5.length ? Math.min(m5[0].time, evalStart) : evalStart;
      const m15Start = m15.length ? Math.min(m15[0].time, m5Start) : m5Start;
      const h1Start = h1.length ? Math.min(h1[0].time, m15Start) : m15Start;
      const h4Start = h4.length ? Math.min(h4[0].time, h1Start) : h1Start;

      const scanSpan = (series, endExclusive) => {
        for (const c of series) {
          if (c.time < pool.formedAt || c.time >= endExclusive) continue;
          if (pool.side === 'SSL' && c.low < pool.price - minPen) {
            pool.state = c.close <= pool.price - minPen ? 'RUN' : 'SWEPT';
            return true;
          }
          if (pool.side === 'BSL' && c.high > pool.price + minPen) {
            pool.state = c.close >= pool.price + minPen ? 'RUN' : 'SWEPT';
            return true;
          }
        }
        return false;
      };

      if (
        (pool.formedAt < h4Start && scanSpan(d1, h4Start)) ||
        (pool.formedAt < h1Start && scanSpan(h4, h1Start)) ||
        (pool.formedAt < m15Start && scanSpan(h1, m15Start)) ||
        (pool.formedAt < m5Start && scanSpan(m15, m5Start)) ||
        (m5.length > 0 && scanSpan(m5, evalStart))
      ) {
        updated.push(pool);
        continue;
      }
    }

    if (pool.rangeType !== 'ERL') {
      updated.push(pool);
      continue;
    }

    for (let i = 0; i < evalCandles.length; i++) {
      const c = evalCandles[i];
      if (c.time < pool.formedAt) continue;

      if (pool.side === 'SSL') {
        if (c.low < pool.price - minPen) {
          if (c.close > pool.price) {
            pool.state = 'SWEPT';
            const ev = makeSweep(pool, 'SSL', tf, i, i, c.low, i, evalCandles);
            pool.sweptAt = ev.confirmedAt;
            sweeps.push(ev);
            break;
          }
          if (hasDisplacementCandle(evalCandles, i, 'BEARISH', atr, dispCfg)) {
            pool.state = 'RUN';
            pool.runAt = closeTime(c.time, tf);
            break;
          }
          let reclaimed = false;
          let extreme = c.low;
          let extremeIdx = i;
          const endR = Math.min(evalCandles.length - 1, i + reclaimBars);
          for (let r = i + 1; r <= endR; r++) {
            const rc = evalCandles[r];
            if (rc.low < extreme) { extreme = rc.low; extremeIdx = r; }
            if (rc.close > pool.price) {
              pool.state = 'SWEPT';
              const ev = makeSweep(pool, 'SSL', tf, i, r, extreme, extremeIdx, evalCandles);
              pool.sweptAt = ev.confirmedAt;
              sweeps.push(ev);
              reclaimed = true;
              break;
            }
          }
          if (reclaimed) break;
          if (i + reclaimBars <= evalCandles.length - 1) {
            pool.state = 'RUN';
            pool.runAt = closeTime(evalCandles[i + reclaimBars].time, tf);
          } else {
            pool.state = 'PENDING_RECLAIM';
          }
          break;
        }
      } else {
        if (c.high > pool.price + minPen) {
          if (c.close < pool.price) {
            pool.state = 'SWEPT';
            const ev = makeSweep(pool, 'BSL', tf, i, i, c.high, i, evalCandles);
            pool.sweptAt = ev.confirmedAt;
            sweeps.push(ev);
            break;
          }
          if (hasDisplacementCandle(evalCandles, i, 'BULLISH', atr, dispCfg)) {
            pool.state = 'RUN';
            pool.runAt = closeTime(c.time, tf);
            break;
          }
          let reclaimed = false;
          let extreme = c.high;
          let extremeIdx = i;
          const endR = Math.min(evalCandles.length - 1, i + reclaimBars);
          for (let r = i + 1; r <= endR; r++) {
            const rc = evalCandles[r];
            if (rc.high > extreme) { extreme = rc.high; extremeIdx = r; }
            if (rc.close < pool.price) {
              pool.state = 'SWEPT';
              const ev = makeSweep(pool, 'BSL', tf, i, r, extreme, extremeIdx, evalCandles);
              pool.sweptAt = ev.confirmedAt;
              sweeps.push(ev);
              reclaimed = true;
              break;
            }
          }
          if (reclaimed) break;
          if (i + reclaimBars <= evalCandles.length - 1) {
            pool.state = 'RUN';
            pool.runAt = closeTime(evalCandles[i + reclaimBars].time, tf);
          } else {
            pool.state = 'PENDING_RECLAIM';
          }
          break;
        }
      }
    }
    updated.push(pool);
  }

  sweeps.sort((a, b) => a.confirmedAt - b.confirmedAt || b.weight - a.weight);
  return { pools: updated, sweeps };
}

function makeSweep(pool, side, tf, penIdx, recIdx, extreme, extremeIdx, candles) {
  const recBar = candles[recIdx];
  const barRange = recBar.high - recBar.low;
  const rejectionWick = side === 'SSL'
    ? Math.max(0, Math.min(recBar.open, recBar.close) - extreme)
    : Math.max(0, extreme - Math.max(recBar.open, recBar.close));
  const rejectionRatio = barRange > 0 ? Number((rejectionWick / barRange).toFixed(2)) : 0;
  return {
    poolId: pool.id,
    side,
    source: pool.source,
    label: pool.label,
    level: pool.price,
    weight: pool.weight,
    tf,
    penetrationIndex: penIdx,
    penetrationTime: candles[penIdx].time,
    reclaimIndex: recIdx,
    reclaimTime: recBar.time,
    confirmedAt: closeTime(recBar.time, tf),
    extreme,
    extremeIndex: extremeIdx,
    rejectionRatio,
    hasRejection: rejectionRatio >= 0.35,
  };
}

/**
 * Selects the Draw on Liquidity (DOL) independently of any entry (spec §2.4):
 * nearest untapped ERL pool in `dolSources` in the bias direction, breaking ties
 * within `dolTieATR * atrH4` by source weight.
 */
function selectDrawOnLiquidity({ pools, direction, currentPrice, atrH4 = 1, config }) {
  if (direction !== 'BULLISH' && direction !== 'BEARISH') return null;
  const cfg = config.liquidity;
  const allowed = new Set(cfg.dolSources);
  const wantSide = direction === 'BULLISH' ? 'BSL' : 'SSL';
  const tie = (cfg.dolTieATR ?? 0.3) * atrH4;

  const candidates = pools
    .filter((p) => {
      if (p.state !== 'UNTAPPED' || p.rangeType !== 'ERL') return false;
      if (p.side !== wantSide || !allowed.has(p.source)) return false;
      return direction === 'BULLISH' ? p.price > currentPrice : p.price < currentPrice;
    })
    .map((p) => ({ pool: p, distance: Math.abs(p.price - currentPrice) }))
    .sort((a, b) => a.distance - b.distance);

  if (!candidates.length) return null;
  const nearestDist = candidates[0].distance;
  const tied = candidates.filter((c) => c.distance <= nearestDist + tie);
  tied.sort((a, b) => b.pool.weight - a.pool.weight || a.distance - b.distance);
  return { pool: tied[0].pool, distance: tied[0].distance, allCandidates: candidates.map((c) => c.pool) };
}

module.exports = {
  detectEqualLevels,
  buildLiquidityPools,
  evaluatePoolsAndSweeps,
  selectDrawOnLiquidity,
};
