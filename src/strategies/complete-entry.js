'use strict';

const { closeTime } = require('../utils/time');
const { overlap } = require('../utils/math');
const { findPostSweepMSS, highestBetween, lowestBetween } = require('../ict/market-structure');
const { detectOrderBlockForLeg, evolveZone, findConfluences } = require('../ict/pd-arrays');
const { isSweepEligibleForWindow } = require('../ict/kill-zones');
const { classifyZone, computeOTE, evaluateZoneAgainstOTE } = require('../ict/premium-discount');
const { makeTrace } = require('./base-strategy');

const ID = 'COMPLETE_ENTRY';
const LABEL = 'ICT Complete Entry Model';

function isFreshForMode(zone, candles, tf, publishMode, direction) {
  if (zone.state === 'INVALIDATED') return false;
  if (publishMode === 'TOUCH') {
    const last = candles[candles.length - 1];
    const lastClose = closeTime(last.time, tf);
    const confirmClose = direction === 'BUY' ? last.close > last.open : last.close < last.open;
    return zone.mitigatedAt === lastClose && confirmClose;
  }
  return zone.state === 'FRESH';
}

/**
 * Maps a liquidity sweep detected on a higher timeframe (e.g. M15) onto M5 candle
 * indices so post-sweep MSS / displacement / OB detection stay aligned to M5 bars.
 */
function mapSweepToEntryTimeframe(sweep, entryCandles, entryTf) {
  if (sweep.tf === entryTf) return sweep;
  let penIdx = entryCandles.findIndex((c) => c.time >= sweep.penetrationTime);
  if (penIdx < 0) return null;

  // Last M5 bar inside the confirmed HTF reclaim candle
  let recIdx = penIdx;
  for (let i = penIdx; i < entryCandles.length; i++) {
    if (entryCandles[i].time < sweep.confirmedAt) recIdx = i;
    else break;
  }

  // Exact M5 bar holding the sweep extreme inside [penIdx, recIdx]
  let extIdx = penIdx;
  let extVal = sweep.side === 'SSL' ? entryCandles[penIdx].low : entryCandles[penIdx].high;
  for (let i = penIdx + 1; i <= recIdx; i++) {
    if (sweep.side === 'SSL' && entryCandles[i].low < extVal) {
      extVal = entryCandles[i].low;
      extIdx = i;
    } else if (sweep.side === 'BSL' && entryCandles[i].high > extVal) {
      extVal = entryCandles[i].high;
      extIdx = i;
    }
  }

  return {
    ...sweep,
    penetrationIndex: penIdx,
    reclaimIndex: Math.min(recIdx, extIdx + 1),
    extremeIndex: extIdx,
    extreme: sweep.side === 'SSL' ? Math.min(sweep.extreme, extVal) : Math.max(sweep.extreme, extVal),
    mappedToTf: entryTf,
  };
}

function buildEntryCandidates(candles, { tf, mss, bias, pdArrays, config }) {
  const legId = `${tf}-MSS-${mss.breakTime}`;
  const out = [];

  const legFvgs = pdArrays.fvg.filter(
    (z) =>
      z.direction === bias &&
      z.originIndex >= Math.max(0, mss.legStartIndex - 1) &&
      z.confirmedIndex <= mss.breakIndex
  );
  const legFvgIds = new Set(legFvgs.map((f) => f.id));

  const legBprs = pdArrays.bpr.filter(
    (z) =>
      z.direction === bias &&
      z.confirmedIndex <= mss.breakIndex &&
      (z.components || []).some((id) => legFvgIds.has(id))
  );

  const legOb = detectOrderBlockForLeg(candles, {
    tf,
    legStartIndex: mss.legStartIndex,
    breakIndex: mss.breakIndex,
    direction: bias,
    sourceLegId: legId,
    cfg: config.pdArrays,
  });

  for (const b of legBprs) out.push({ ...b, sourceLegId: legId, displayType: 'BPR' });

  if (legOb) {
    for (const f of legFvgs) {
      const ov = overlap(legOb, f);
      if (ov && ov.top > ov.bottom) {
        const comp = evolveZone(
          {
            id: `${tf}-OBFVG-${bias[0]}-${legOb.originTime}-${f.originTime}`,
            type: 'OB_FVG',
            displayType: 'OB ∩ FVG',
            direction: bias,
            tf,
            top: ov.top,
            bottom: ov.bottom,
            ce: (ov.top + ov.bottom) / 2,
            originIndex: Math.min(legOb.originIndex, f.originIndex),
            originTime: Math.min(legOb.originTime, f.originTime),
            confirmedIndex: Math.max(legOb.confirmedIndex, f.confirmedIndex),
            confirmedAt: Math.max(legOb.confirmedAt, f.confirmedAt),
            sourceLegId: legId,
            componentIds: [legOb.id, f.id],
            entryEligible: true,
          },
          candles,
          tf
        );
        out.push(comp);
      }
    }
    out.push({ ...legOb, displayType: 'OB' });
  }

  for (const f of legFvgs) out.push({ ...f, sourceLegId: legId, displayType: 'FVG' });

  const order = config.pdArrays.entryPriority || ['BPR', 'OB_FVG', 'FVG', 'OB'];
  out.sort((a, b) => {
    const pa = order.indexOf(a.type);
    const pb = order.indexOf(b.type);
    if (pa !== pb) return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb);
    // Tie-break: deeper discount (lower top for BUY) or deeper premium (higher bottom for SELL)
    return bias === 'BULLISH' ? a.top - b.top : b.bottom - a.bottom;
  });

  return out;
}

/**
 * Primary strategy: ICT Complete Entry Model (13-step sequence, spec §2.9).
 * Never skips confirmation steps.
 */
function evaluate(ctx, config) {
  const trace = [makeTrace('IDLE', 'START')];
  const cfg = config.completeEntry;
  if (!cfg.enabled) {
    trace.push(makeTrace('IDLE', 'STRATEGY_DISABLED'));
    return { candidates: [], trace, noTradeReason: 'STRATEGY_DISABLED' };
  }

  // Steps 1-4: HTF context
  const bias = ctx.dailyBias.bias;
  if (bias === 'NEUTRAL') {
    trace.push(makeTrace('IDLE', 'NO_BIAS', { detail: ctx.dailyBias.reason }));
    return { candidates: [], trace, noTradeReason: 'NO_BIAS' };
  }
  if (!ctx.dol) {
    trace.push(makeTrace('IDLE', 'NO_DOL'));
    return { candidates: [], trace, noTradeReason: 'NO_DOL' };
  }
  if (!ctx.dealingRangeH4.valid) {
    trace.push(makeTrace('IDLE', 'NO_DEALING_RANGE', { detail: ctx.dealingRangeH4.reason }));
    return { candidates: [], trace, noTradeReason: 'NO_DEALING_RANGE' };
  }
  trace.push(makeTrace('CONTEXT_OK', 'HTF_READY', { bias, dol: ctx.dol.pool.label }));

  // Step 5: Kill Zone
  const window = ctx.tradableWindow;
  if (!window) {
    trace.push(makeTrace('CONTEXT_OK', 'OUTSIDE_KILL_ZONE'));
    return { candidates: [], trace, noTradeReason: 'OUTSIDE_KILL_ZONE' };
  }
  trace.push(makeTrace('IN_WINDOW', 'KILL_ZONE_OPEN', { session: window.name }));

  // Step 6: Liquidity sweep against directional bias
  const wantSide = bias === 'BULLISH' ? 'SSL' : 'BSL';
  const allowedSources = new Set(config.liquidity.sweepPoolSources);
  const eligibleSweeps = ctx.sweeps
    .filter(
      (s) =>
        s.side === wantSide &&
        allowedSources.has(s.source) &&
        isSweepEligibleForWindow(s.penetrationTime, window, config.sessions.sweepLeadMinutes) &&
        s.confirmedAt <= window.endMs
    )
    .sort((a, b) => b.weight - a.weight || b.confirmedAt - a.confirmedAt);

  if (!eligibleSweeps.length) {
    trace.push(makeTrace('IN_WINDOW', 'NO_QUALIFYING_SWEEP'));
    return { candidates: [], trace, noTradeReason: 'NO_QUALIFYING_SWEEP' };
  }

  const tf = 'M5'; // Enforced M5-only entry confirmation (never M1)
  if (cfg.mssTimeframe && cfg.mssTimeframe !== 'M5') {
    trace.push(makeTrace('IN_WINDOW', 'NON_M5_ENTRY_BLOCKED', { requested: cfg.mssTimeframe }));
    return { candidates: [], trace, noTradeReason: 'NON_M5_ENTRY_BLOCKED' };
  }
  const candles = ctx.candlesByTf[tf];
  if (!candles || candles.length < 5) {
    trace.push(makeTrace('IN_WINDOW', 'INSUFFICIENT_LTF_CANDLES'));
    return { candidates: [], trace, noTradeReason: 'INSUFFICIENT_LTF_CANDLES' };
  }
  const lastIdx = candles.length - 1;
  const direction = bias === 'BULLISH' ? 'BUY' : 'SELL';
  const allHigherZones = [
    ...(ctx.pdArraysByTf.H4?.all || []),
    ...(ctx.pdArraysByTf.H1?.all || []),
    ...(ctx.pdArraysByTf.M15?.all || []),
    ...(ctx.pdArraysByTf.M5?.all || []),
  ];

  const candidates = [];
  let lastFailReason = 'NO_MSS_WITHIN_WINDOW';

  for (const rawSweep of eligibleSweeps) {
    const sweep = mapSweepToEntryTimeframe(rawSweep, candles, tf);
    if (!sweep) continue;
    trace.push(makeTrace('SWEPT', 'LIQUIDITY_SWEPT', { pool: sweep.label, tf: sweep.tf, level: sweep.level, extreme: sweep.extreme }));

    // Step 7: MSS (close-based CHoCH of pre-sweep swing + displacement)
    const mss = findPostSweepMSS(candles, {
      swings: ctx.swingsByTf[tf],
      sweep,
      direction: bias,
      tf,
      atr: ctx.atrsByTf[tf],
      fvgs: ctx.pdArraysByTf[tf].fvg,
      config,
      maxBars: cfg.mssMaxBarsAfterSweep,
    });
    if (!mss.found) {
      lastFailReason = mss.reason;
      trace.push(makeTrace('SWEPT', mss.reason, { pool: sweep.label }));
      continue;
    }
    if (mss.breakTime < window.startMs || mss.breakCloseTime > window.endMs) {
      lastFailReason = 'MSS_OUTSIDE_KILL_ZONE';
      trace.push(makeTrace('SWEPT', 'MSS_OUTSIDE_KILL_ZONE'));
      continue;
    }
    if (config.publishMode === 'PENDING' && lastIdx - mss.breakIndex > cfg.maxPublishDelayBars) {
      lastFailReason = 'MSS_STALE';
      continue;
    }

    // Ensure sweep extreme was not broken after MSS before arming
    const extremeBroken = candles.slice(mss.breakIndex + 1).some((c) =>
      direction === 'BUY' ? c.close < sweep.extreme : c.close > sweep.extreme
    );
    if (extremeBroken) {
      lastFailReason = 'SWEEP_EXTREME_BROKEN';
      continue;
    }

    trace.push(makeTrace('MSS', 'MSS_CONFIRMED', { level: mss.level, strength: mss.displacement.strength }));

    // Displacement leg extreme (frozen at arming time)
    const legExt = direction === 'BUY'
      ? highestBetween(candles, sweep.extremeIndex, lastIdx)
      : lowestBetween(candles, sweep.extremeIndex, lastIdx);
    const ote = computeOTE({
      direction,
      startPrice: sweep.extreme,
      endPrice: legExt.price,
      ote: config.ote,
    });

    // Step 8: Entry PD array from the displacement leg
    const rawZones = buildEntryCandidates(candles, {
      tf,
      mss,
      bias,
      pdArrays: ctx.pdArraysByTf[tf],
      config,
    });
    const modeZones = rawZones.filter((z) => isFreshForMode(z, candles, tf, config.publishMode, direction));
    if (!modeZones.length) {
      lastFailReason = rawZones.length ? 'NO_FRESH_PD_ARRAY' : 'NO_PD_ARRAY_IN_LEG';
      trace.push(makeTrace('MSS', lastFailReason));
      continue;
    }

    // Prefer highest-priority zone that satisfies H4 discount/premium and leg 50% EQ
    const picked =
      modeZones.find((z) => {
        const loc = classifyZone(z, ctx.dealingRangeH4);
        const oteEval = evaluateZoneAgainstOTE(z, ote);
        const htfOk = direction === 'BUY' ? loc.inDiscount : loc.inPremium;
        const legOk = !config.dealingRange.requireLegDiscount || oteEval.inLegDiscountOrPremium;
        return htfOk && legOk;
      }) || modeZones[0];

    const h4Location = classifyZone(picked, ctx.dealingRangeH4);
    const d1Location = ctx.dealingRangeD1.valid ? classifyZone(picked, ctx.dealingRangeD1) : null;
    const oteEval = evaluateZoneAgainstOTE(picked, ote);
    const confluences = findConfluences(picked, allHigherZones);
    const hasCisd = (ctx.structureByTf[tf]?.cisdEvents || []).some(
      (ev) => ev.direction === bias && ev.breakIndex >= mss.legStartIndex && ev.breakIndex <= mss.breakIndex
    );

    trace.push(makeTrace('ARMED', 'CANDIDATE_READY', { zoneType: picked.displayType, top: picked.top, bottom: picked.bottom }));

    const obConfluence = confluences.some((z) => z.type === 'OB') || picked.type === 'OB' || picked.type === 'OB_FVG';

    candidates.push({
      strategy: ID,
      strategyLabel: LABEL,
      symbol: config.symbol,
      direction,
      timeframe: tf,
      liquidityTimeframe: sweep.tf,
      window,
      bias: ctx.dailyBias,
      dol: ctx.dol.pool,
      sweep,
      mss,
      displacement: mss.displacement,
      entryZone: picked,
      structuralStopAnchor: sweep.extreme,
      legExtreme: legExt.price,
      ote,
      oteEval,
      h4Location,
      d1Location,
      confluences,
      obConfluence,
      hasCisd,
      createdAt: ctx.asOfMs,
      expiresAt: window.endMs + config.sessions.pendingGraceMinutes * 60_000,
    });
    break; // one candidate per evaluation from the highest-priority valid sweep
  }

  return { candidates, trace, noTradeReason: candidates.length ? null : lastFailReason };
}

module.exports = { id: ID, label: LABEL, evaluate };
